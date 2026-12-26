package main

import (
	"context"
	"encoding/json"
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// Only aggregate counters are persisted. NULL means a provider did not
// disclose a charge, whereas an explicit zero means a free call.
const aiUsageSchema = `CREATE TABLE IF NOT EXISTS ai_usage_daily (
	owner_account_id INTEGER NOT NULL,
	day TEXT NOT NULL,
	provider TEXT NOT NULL,
	model TEXT NOT NULL,
	calls INTEGER NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	total_tokens INTEGER NOT NULL,
	priced_calls INTEGER NOT NULL,
	rub_nano INTEGER,
	usd_nano INTEGER,
	PRIMARY KEY (owner_account_id, day, provider, model)
) WITHOUT ROWID`

var aiUsageZone = time.FixedZone("MSK", 3*60*60)

type aiUsageTotals struct {
	Calls        int64    `json:"calls"`
	InputTokens  int64    `json:"inputTokens"`
	OutputTokens int64    `json:"outputTokens"`
	TotalTokens  int64    `json:"totalTokens"`
	PricedCalls  int64    `json:"pricedCalls"`
	CostRub      *float64 `json:"costRub"`
	CostUsd      *float64 `json:"costUsd"`
}

type aiUsageGroup struct {
	Date     string `json:"date,omitempty"`
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model,omitempty"`
	aiUsageTotals
}

type aiUsageReport struct {
	Date   string         `json:"date"`
	Month  string         `json:"month"`
	Today  aiUsageTotals  `json:"today"`
	Total  aiUsageTotals  `json:"total"`
	Days   []aiUsageGroup `json:"days"`
	Models []aiUsageGroup `json:"models"`
}

func aiUsageTokens(usage map[string]json.RawMessage, names ...string) int64 {
	for _, name := range names {
		if n, err := strconv.ParseInt(string(usage[name]), 10, 32); err == nil && n >= 0 {
			return n
		}
	}
	return 0
}

// Small charges are accumulated in billionths of a currency unit, never
// rounded to cents per call. Provider cost_details are not extra charges.
func aiUsageNano(values ...string) *int64 {
	for _, raw := range values {
		s := strings.TrimSpace(raw)
		if len(s) > 40 {
			continue
		}
		if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
			s = strings.TrimSpace(s[1 : len(s)-1])
		}
		v, err := strconv.ParseFloat(s, 64)
		if err != nil || !json.Valid([]byte(s)) || v < 0 || v >= 1e7 {
			continue
		}
		n := int64(math.Round(v * 1e9))
		if n != 0 || v == 0 {
			return &n
		}
	}
	return nil
}

func aiUsageCost(provider string, header http.Header, usage map[string]json.RawMessage) (rub, usd *int64) {
	switch provider {
	case "aitunnel":
		if !strings.EqualFold(strings.TrimSpace(header.Get("X-AITunnel-Cost-Pending")), "true") {
			rub = aiUsageNano(header.Get("cost-rub"), string(usage["cost_rub"]), string(usage["cost"]))
		}
	case "openrouter":
		usd = aiUsageNano(string(usage["cost"]))
	case "odirouter":
		// A generic cost has no reliable currency on this endpoint.
		rub = aiUsageNano(string(usage["cost_rub"]))
		if rub == nil {
			usd = aiUsageNano(string(usage["cost_usd"]))
		}
	}
	return
}

// Called once per successful model response, before Sales parses its content.
// An inherited installation key must never be attributed to an individual company.
func recordAIUsage(cfg aiConfig, model string, resp *http.Response, data []byte) {
	if !cfg.OwnAPIKey || cfg.OwnerID <= 0 || cfg.APIKey == "" || resp == nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return
	}
	var reply *struct {
		Error  json.RawMessage            `json:"error"`
		Status string                     `json:"status"`
		Type   string                     `json:"type"`
		Usage  map[string]json.RawMessage `json:"usage"`
	}
	if json.Unmarshal(data, &reply) != nil || reply == nil ||
		(len(reply.Error) != 0 && string(reply.Error) != "null") || reply.Status == "failed" || reply.Type == "error" {
		return
	}
	model = strings.TrimSpace(model)
	if model == "" || len(model) > 250 || strings.Contains(model, cfg.APIKey) || (cfg.VPNKey != "" && strings.Contains(model, cfg.VPNKey)) {
		model = "—"
	}
	provider := aiProvider(cfg.BaseURL)
	input := aiUsageTokens(reply.Usage, "prompt_tokens", "input_tokens")
	output := aiUsageTokens(reply.Usage, "completion_tokens", "output_tokens")
	total := aiUsageTokens(reply.Usage, "total_tokens")
	if total == 0 {
		total = input + output
	}
	rub, usd := aiUsageCost(provider, resp.Header, reply.Usage)
	day := time.Now().In(aiUsageZone).Format(time.DateOnly)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, err := db.ExecContext(ctx, `INSERT INTO ai_usage_daily
		(owner_account_id, day, provider, model, calls, input_tokens, output_tokens, total_tokens, priced_calls, rub_nano, usd_nano)
		VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (owner_account_id, day, provider, model) DO UPDATE SET
		calls = calls + 1,
		input_tokens = input_tokens + excluded.input_tokens,
		output_tokens = output_tokens + excluded.output_tokens,
		total_tokens = total_tokens + excluded.total_tokens,
		priced_calls = priced_calls + excluded.priced_calls,
		rub_nano = COALESCE(rub_nano + excluded.rub_nano, rub_nano, excluded.rub_nano),
		usd_nano = COALESCE(usd_nano + excluded.usd_nano, usd_nano, excluded.usd_nano)`,
		cfg.OwnerID, day, provider, model, input, output, total, rub != nil || usd != nil, rub, usd)
	if err != nil {
		log.Printf("[ai] usage could not be saved: %T", err)
	}
}

func readAIUsage(ctx context.Context, ownerID int, now time.Time) (aiUsageReport, error) {
	date := now.In(aiUsageZone)
	report := aiUsageReport{
		Date: date.Format(time.DateOnly), Month: date.Format("2006-01"),
		Days: []aiUsageGroup{}, Models: []aiUsageGroup{},
	}
	// Three grouping levels from one consistent snapshot; no per-call history.
	rows, err := db.QueryContext(ctx, `WITH groups(kind) AS (VALUES ('day'), ('model'), ('total'))
		SELECT kind, CASE WHEN kind='day' THEN day ELSE '' END,
			CASE WHEN kind='model' THEN provider ELSE '' END,
			CASE WHEN kind='model' THEN model ELSE '' END,
			sum(calls), sum(input_tokens), sum(output_tokens), sum(total_tokens), sum(priced_calls),
			sum(rub_nano)/1e9, sum(usd_nano)/1e9
		FROM ai_usage_daily CROSS JOIN groups
		WHERE owner_account_id=? AND day BETWEEN ? AND ?
		GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 5 DESC, 3, 4`, ownerID, report.Month+"-01", report.Date)
	if err != nil {
		return report, err
	}
	defer rows.Close()
	for rows.Next() {
		var kind string
		var row aiUsageGroup
		if err := rows.Scan(&kind, &row.Date, &row.Provider, &row.Model, &row.Calls, &row.InputTokens,
			&row.OutputTokens, &row.TotalTokens, &row.PricedCalls, &row.CostRub, &row.CostUsd); err != nil {
			return report, err
		}
		switch kind {
		case "day":
			report.Days = append(report.Days, row)
			if row.Date == report.Date {
				report.Today = row.aiUsageTotals
			}
		case "model":
			report.Models = append(report.Models, row)
		case "total":
			report.Total = row.aiUsageTotals
		}
	}
	return report, rows.Err()
}

func getAIUsage(c *gin.Context) {
	cfg, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	report, err := readAIUsage(c.Request.Context(), cfg.OwnerID, time.Now())
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось получить статистику ИИ."})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, report)
}
