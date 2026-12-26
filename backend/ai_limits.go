package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

const aiLimitsSchema = `CREATE TABLE IF NOT EXISTS ai_spending_limits (
	owner_account_id INTEGER PRIMARY KEY,
	daily_rub INTEGER NOT NULL DEFAULT 0 CHECK (daily_rub BETWEEN 0 AND 10000000),
	monthly_rub INTEGER NOT NULL DEFAULT 0 CHECK (monthly_rub BETWEEN 0 AND 10000000)
)`

type aiLimits struct {
	DailyRub   int64 `json:"dailyRub"`
	MonthlyRub int64 `json:"monthlyRub"`
}

func readAILimits(ctx context.Context, ownerID int) (aiLimits, error) {
	var limits aiLimits
	err := db.QueryRowContext(ctx, `SELECT daily_rub, monthly_rub
		FROM ai_spending_limits WHERE owner_account_id = ?`, ownerID).
		Scan(&limits.DailyRub, &limits.MonthlyRub)
	if errors.Is(err, sql.ErrNoRows) {
		return aiLimits{}, nil
	}
	return limits, err
}

func getAILimits(c *gin.Context) {
	cfg, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	limits, err := readAILimits(c.Request.Context(), cfg.OwnerID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить лимиты расходов AITUNNEL."})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, limits)
}

func setAILimits(c *gin.Context) {
	cfg, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	// PUT replaces both values. Missing or null fields must not turn a limit off.
	var input struct {
		// The shared API client includes the active point. Only the authenticated
		// owner's ID from loadAIConfig determines which limits get updated.
		AccountID  json.RawMessage `json:"accountId"`
		DailyRub   *int64          `json:"dailyRub"`
		MonthlyRub *int64          `json:"monthlyRub"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(&struct{}{}) != io.EOF ||
		input.DailyRub == nil || input.MonthlyRub == nil ||
		*input.DailyRub < 0 || *input.DailyRub > 10_000_000 ||
		*input.MonthlyRub < 0 || *input.MonthlyRub > 10_000_000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите оба лимита целыми числами от 0 до 10 000 000 ₽. Ноль отключает лимит."})
		return
	}
	limits := aiLimits{DailyRub: *input.DailyRub, MonthlyRub: *input.MonthlyRub}
	_, err := db.ExecContext(c.Request.Context(), `INSERT INTO ai_spending_limits
		(owner_account_id, daily_rub, monthly_rub) VALUES (?, ?, ?)
		ON CONFLICT(owner_account_id) DO UPDATE SET
		daily_rub = excluded.daily_rub, monthly_rub = excluded.monthly_rub`,
		cfg.OwnerID, limits.DailyRub, limits.MonthlyRub)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить лимиты расходов AITUNNEL."})
		return
	}
	c.JSON(http.StatusOK, limits)
}

// The provider reports a price after a call. These thresholds block subsequent
// requests based on recorded charges, without estimating or reserving funds.
func checkAILimits(ctx context.Context, cfg aiConfig) error {
	if !cfg.OwnAPIKey || cfg.OwnerID <= 0 || cfg.APIKey == "" || aiProvider(cfg.BaseURL) != "aitunnel" || db == nil {
		return nil
	}
	return checkAILimitsAt(ctx, cfg.OwnerID, time.Now())
}

func checkAILimitsAt(ctx context.Context, ownerID int, now time.Time) error {
	limits, err := readAILimits(ctx, ownerID)
	if err != nil {
		if strings.Contains(err.Error(), "no such table: ai_spending_limits") {
			return nil
		}
		log.Printf("[ai] spending limits unavailable: %T", err)
		return errors.New("Не удалось проверить лимиты AITUNNEL. Повторите запрос позже.")
	}
	if limits.DailyRub == 0 && limits.MonthlyRub == 0 {
		return nil
	}
	date := now.In(aiUsageZone)
	today, start := date.Format(time.DateOnly), date.Format("2006-01")+"-01"
	if limits.MonthlyRub == 0 {
		start = today
	}
	var daily, monthly int64
	err = db.QueryRowContext(ctx, `SELECT
		COALESCE(SUM(CASE WHEN day = ? THEN rub_nano END), 0),
		COALESCE(SUM(rub_nano), 0)
		FROM ai_usage_daily
		WHERE owner_account_id = ? AND provider = 'aitunnel'
			AND day BETWEEN ? AND ? AND rub_nano IS NOT NULL`,
		today, ownerID, start, today).Scan(&daily, &monthly)
	if err != nil {
		return errors.New("Не удалось проверить расходы AITUNNEL. Повторите запрос позже.")
	}
	const nanoPerRub = 1_000_000_000
	if limits.MonthlyRub > 0 && monthly >= limits.MonthlyRub*nanoPerRub {
		return errors.New("Достигнут месячный лимит расходов AITUNNEL. Измените лимит в настройках ИИ или дождитесь начала месяца по Москве.")
	}
	if limits.DailyRub > 0 && daily >= limits.DailyRub*nanoPerRub {
		return errors.New("Достигнут дневной лимит расходов AITUNNEL. Измените лимит в настройках ИИ или дождитесь полуночи по Москве.")
	}
	return nil
}
