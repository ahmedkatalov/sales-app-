package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAILimitsSettings(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	wsExec(t, tdb, aiLimitsSchema)
	aiConfigSnapshot.Store(&aiConfig{BaseURL: aiProviderURLs["openrouter"]})
	id := 1
	router := aiSettingsTestRouter(&id)
	const path = "/settings/ai/limits"
	router.GET(path, getAILimits)
	router.PUT(path, setAILimits)
	request := func(method, body string, status int) aiLimits {
		t.Helper()
		w := aiSettingsTestRequest(router, method, path+"?ownerAccountId=20", body)
		if w.Code != status {
			t.Fatalf("unexpected %s response: %d %s", method, w.Code, w.Body)
		}
		var got aiLimits
		if status == http.StatusOK {
			if json.Unmarshal(w.Body.Bytes(), &got) != nil || !strings.Contains(w.Body.String(), `"dailyRub":`) || !strings.Contains(w.Body.String(), `"monthlyRub":`) {
				t.Fatalf("invalid limits response: %s", w.Body)
			}
		} else if !strings.Contains(w.Body.String(), `"error":`) || strings.Contains(w.Body.String(), "ai_spending_limits") {
			t.Fatalf("invalid error: %s", w.Body)
		}
		return got
	}
	if got := request("GET", "", 200); got != (aiLimits{}) {
		t.Fatal("limits should be off by default")
	}
	const first = `{"dailyRub":25,"monthlyRub":10000000,"accountId":20}`
	want := aiLimits{DailyRub: 25, MonthlyRub: 10_000_000}
	if got := request("PUT", first, 200); got != want {
		t.Fatalf("wrong saved limits: %+v", got)
	}
	for _, invalid := range []string{
		`{}`, `null`, `{"dailyRub":1}`, `{"dailyRub":0,"monthlyRub":null}`,
		`{"dailyRub":"1","monthlyRub":0}`, `{"dailyRub":0,"monthlyRub":2.5}`,
		`{"dailyRub":-1,"monthlyRub":5}`, `{"dailyRub":5,"monthlyRub":-1}`,
		`{"dailyRub":10000001,"monthlyRub":0}`, `{"dailyRub":0,"monthlyRub":10000001}`,
		`{"dailyRub":1,"monthlyRub":1,"ownerAccountId":20}`, first + "{}",
		first + strings.Repeat(" ", 4096),
	} {
		request("PUT", invalid, 400)
	}
	id = 3
	if got := request("GET", "", 200); got != (aiLimits{}) {
		t.Fatalf("read another company's limits: %+v", got)
	}
	id = 2
	request("GET", "", 403)
	request("PUT", first, 403)
	id = 4
	if got := request("GET", "", 200); got != want {
		t.Fatalf("branch admin did not see original limits: %+v", got)
	}
	request("PUT", `{"dailyRub":0,"monthlyRub":0}`, 200)
	id = 1
	if got := request("GET", "", 200); got != (aiLimits{}) || wsCount(t, tdb, "SELECT count(*) FROM ai_account_settings") != 0 {
		t.Fatal("disabling limits failed or changed the provider settings")
	}
	wsExec(t, tdb, "DROP TABLE ai_spending_limits")
	request("GET", "", 500)
	request("PUT", first, 500)
}

func TestAILimitsCalendarAndPrecision(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	wsExec(t, tdb, aiLimitsSchema)
	wsExec(t, tdb, aiUsageSchema)
	wsExec(t, tdb, "INSERT INTO ai_spending_limits VALUES(10,1,2)")
	wsExec(t, tdb, `INSERT INTO ai_usage_daily VALUES
		(10,'2026-01-31','aitunnel','model',1,0,0,0,1,9000000000,NULL),
		(10,'2026-02-01','aitunnel','model',1,0,0,0,1,999999999,NULL),
		(10,'2026-02-01','aitunnel','pending',1,0,0,0,0,NULL,NULL),
		(10,'2026-02-01','aitunnel','other-currency',1,0,0,0,1,NULL,5000000000),
		(10,'2026-02-01','odirouter','model',1,0,0,0,1,5000000000,NULL),
		(20,'2026-02-01','aitunnel','model',1,0,0,0,1,5000000000,NULL),
		(10,'2026-02-02','aitunnel','model',1,0,0,0,1,1000000000,NULL)`)
	check := func(at time.Time, want string) {
		t.Helper()
		err := checkAILimitsAt(context.Background(), 10, at)
		if (want == "" && err != nil) || (want != "" && (err == nil || !strings.Contains(err.Error(), want))) {
			t.Fatalf("at %v expected %q, got %v", at, want, err)
		}
	}
	february := time.Date(2026, 1, 31, 21, 0, 0, 0, time.UTC)
	check(february.Add(-time.Second), "месячный")
	check(february, "")
	wsExec(t, tdb, `INSERT INTO ai_usage_daily VALUES(10,'2026-02-01','aitunnel','second',1,0,0,0,1,1,NULL)`)
	check(february, "дневной")
	check(february.Add(24*time.Hour), "месячный")
	wsExec(t, tdb, "UPDATE ai_spending_limits SET daily_rub=0")
	check(february, "")
	check(february.Add(24*time.Hour), "месячный")
	wsExec(t, tdb, "UPDATE ai_spending_limits SET daily_rub=1, monthly_rub=0")
	check(february.Add(48*time.Hour), "")
	check(february, "дневной")
}

func TestAILimitsEnforceOwnAITunnelOnly(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	ctx := context.Background()
	cfg := aiConfig{OwnAPIKey: true, OwnerID: 10, APIKey: "test-key", BaseURL: aiProviderURLs["aitunnel"]}
	if err := checkAILimits(ctx, cfg); err != nil {
		t.Fatalf("missing tables blocked the request: %v", err)
	}
	wsExec(t, tdb, aiLimitsSchema)
	wsExec(t, tdb, "INSERT INTO ai_spending_limits VALUES(10,1,0)")
	if err := checkAILimits(ctx, cfg); err == nil {
		t.Fatal("configured limit silently bypassed when accounting is unavailable")
	}
	wsExec(t, tdb, aiUsageSchema)
	recordAIUsage(cfg, "demo", &http.Response{StatusCode: 200}, []byte(`{"usage":{"cost_rub":1.1}}`))
	if err := checkAILimits(ctx, cfg); err == nil || !strings.Contains(err.Error(), "дневной") {
		t.Fatalf("recorded charge did not trigger limit: %v", err)
	}
	for _, other := range []aiConfig{
		{OwnerID: 10, APIKey: "server-key", BaseURL: cfg.BaseURL},
		{OwnerID: 20, OwnAPIKey: true, APIKey: "test-key", BaseURL: cfg.BaseURL},
		{OwnerID: 10, OwnAPIKey: true, APIKey: "other-key", BaseURL: aiProviderURLs["openrouter"]},
	} {
		if err := checkAILimits(ctx, other); err != nil {
			t.Fatalf("limit applied outside its scope: %v", err)
		}
	}
	wsExec(t, tdb, "UPDATE ai_spending_limits SET daily_rub=0")
	if err := checkAILimits(ctx, cfg); err != nil {
		t.Fatalf("disabled limit still enforced: %v", err)
	}
}
