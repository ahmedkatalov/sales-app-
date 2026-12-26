package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAIUsageCost(t *testing.T) {
	h := http.Header{}
	h.Set("cost-rub", "1.05")
	usage := map[string]json.RawMessage{"cost_rub": []byte(`"2.07"`), "cost": []byte("3.3e-6")}
	rub, usd := aiUsageCost("aitunnel", h, usage)
	if rub == nil || *rub != 1050000000 || usd != nil {
		t.Fatalf("expected the authoritative AITUNNEL header, got %v / %v", rub, usd)
	}
	h.Set("X-AITunnel-Cost-Pending", "true")
	if rub, usd = aiUsageCost("aitunnel", h, usage); rub != nil || usd != nil {
		t.Fatal("pending cost should be unknown")
	}
	if rub, usd = aiUsageCost("openrouter", h, usage); rub != nil || usd == nil || *usd != 3300 {
		t.Fatal("OpenRouter should use only usage.cost in USD")
	}
	if rub, usd = aiUsageCost("odirouter", nil, usage); rub == nil || *rub != 2070000000 || usd != nil {
		t.Fatal("explicit currency missing")
	}
	delete(usage, "cost_rub")
	for _, provider := range []string{"odirouter", "openai", "custom"} {
		if rub, usd = aiUsageCost(provider, h, usage); rub != nil || usd != nil {
			t.Fatalf("assumed cost currency for %s", provider)
		}
	}
	for _, price := range []string{"", " ", "null", "-1", "NaN", "1_0", "Inf", "1e13", "1e-12", "0x1p0"} {
		if aiUsageNano(price) != nil {
			t.Errorf("accepted price %q", price)
		}
	}
}

func TestAIUsageOwnerAndResponseIsolation(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	wsExec(t, tdb, aiUsageSchema)
	id := 1
	router := aiSettingsTestRouter(&id)
	router.GET("/usage-test", getAIUsage)
	read := func() aiUsageReport {
		t.Helper()
		w := aiSettingsTestRequest(router, "GET", "/usage-test?ownerAccountId=20", "")
		var report aiUsageReport
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &report) != nil || strings.Contains(w.Body.String(), "secret") {
			t.Fatalf("unexpected report: %d %s", w.Code, w.Body)
		}
		return report
	}
	cfg := aiConfig{OwnAPIKey: true, OwnerID: 10, APIKey: "secret-api", VPNKey: "secret-vpn", BaseURL: aiProviderURLs["openrouter"]}
	resp := &http.Response{StatusCode: 200}
	reply := []byte(`{"usage":{"cost":0.0000033,"prompt_tokens":15,"completion_tokens":12},"model":"secret-api","choices":[{"message":{"content":"secret-data"}}]}`)
	recordAIUsage(cfg, "demo", &http.Response{StatusCode: 429}, reply)
	recordAIUsage(cfg, "demo", resp, []byte(`{"error":{"code":401}}`))
	recordAIUsage(cfg, "demo", resp, []byte(`null `))
	cfg.OwnAPIKey = false
	recordAIUsage(cfg, "demo", resp, reply)
	if r := read(); r.Total.Calls != 0 || r.Total.CostRub != nil || r.Total.CostUsd != nil || r.Models == nil || r.Days == nil {
		t.Fatalf("failed, inherited or absent response counted: %+v", r)
	}
	cfg.OwnAPIKey = true
	recordAIUsage(cfg, "demo", resp, []byte(`{"usage":{"total_tokens":6}}`))
	recordAIUsage(cfg, "demo", resp, reply)
	recordAIUsage(cfg, "demo", resp, []byte(`{"usage":{"input_tokens":8,"output_tokens":2,"total_tokens":10}}`))
	recordAIUsage(cfg, "demo", resp, reply)
	recordAIUsage(cfg, "secret-api", resp, []byte(`{"usage":{"cost":0}}`))
	recordAIUsage(cfg, "prefix-secret-vpn", resp, []byte(`{"choices":[]}`))
	cfg.OwnerID = 20
	recordAIUsage(cfg, "other", resp, reply)
	r := read()
	s := r.Today
	if s.Calls != 6 || s.PricedCalls != 3 || s.CostUsd == nil || *s.CostUsd != 0.0000066 || s.CostRub != nil || s.InputTokens != 38 || s.OutputTokens != 26 || s.TotalTokens != 70 {
		t.Fatalf("wrong totals: %+v", s)
	}
	if len(r.Days) != 1 || len(r.Models) != 2 || r.Models[0].Model != "demo" || r.Models[0].Calls != 4 || r.Models[1].CostUsd == nil || *r.Models[1].CostUsd != 0 {
		t.Fatalf("incorrect grouping or missing explicit zero: %+v", r)
	}
	id = 3
	if r = read(); r.Total.Calls != 1 || r.Models[0].Model != "other" {
		t.Fatal("unexpected usage for another company")
	}
	id = 2
	if w := aiSettingsTestRequest(router, "GET", "/usage-test", ""); w.Code != http.StatusForbidden {
		t.Errorf("cashier got HTTP %d", w.Code)
	}
}

func TestAIUsageCalendar(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	wsExec(t, tdb, aiUsageSchema)
	for _, day := range []string{"2026-01-31", "2026-02-01", "2026-02-02", "2026-02-03"} {
		wsExec(t, tdb, `INSERT INTO ai_usage_daily VALUES(10,?,'aitunnel','demo',1,12,23,35,1,150000000,NULL)`, day)
	}
	at := time.Date(2026, 2, 1, 21, 0, 0, 0, time.UTC)
	r, err := readAIUsage(context.Background(), 10, at)
	if err != nil || r.Date != "2026-02-02" || r.Month != "2026-02" || len(r.Days) != 2 || r.Total.Calls != 2 || r.Today.Calls != 1 || len(r.Models) != 1 || r.Models[0].CostRub == nil || *r.Models[0].CostRub != 0.3 {
		t.Fatalf("date or model aggregation: %v %+v", err, r)
	}
}
