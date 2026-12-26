package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAIBalanceScopeAndDraft(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	fallback := aiConfig{APIKey: "test-server-secret", BaseURL: aiProviderURLs["openrouter"]}
	aiConfigSnapshot.Store(&fallback)
	wsExec(t, tdb, `INSERT INTO ai_account_settings(owner_account_id,api_key,base_url) VALUES(10,?,?)`, "test-company-secret", fallback.BaseURL)
	user := 1
	router := aiSettingsTestRouter(&user)
	const path = "/settings/ai/balance"
	router.POST(path, getAIBalance)
	request := func(body string, status int) aiBalance {
		t.Helper()
		r := aiSettingsTestRequest(router, http.MethodPost, path+"?ownerAccountId=10", body)
		if r.Code != status || strings.Contains(r.Body.String(), "secret") || r.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unexpected response %d: %s", r.Code, r.Body.String())
		}
		var got aiBalance
		if status == http.StatusOK {
			if err := json.Unmarshal(r.Body.Bytes(), &got); err != nil || got.CheckedAt.IsZero() || got.CheckedAt.Location() != time.UTC {
				t.Fatalf("unexpected balance: %s", r.Body.String())
			}
		} else if !strings.Contains(r.Body.String(), `"error":`) || strings.Contains(r.Body.String(), `"amount":`) {
			t.Fatalf("unexpected error: %s", r.Body.String())
		}
		return got
	}

	var calls int
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != http.MethodGet || r.URL.String() != "https://openrouter.ai/api/v1/credits" ||
			r.Header.Get("Authorization") != "Bearer test-company-secret" {
			t.Fatal("sent a balance request to the wrong provider or with the wrong company key")
		}
		body := `{"data":{"total_credits":100.5,"total_usage":25.75,"grant_credits":250,"grant_usage":102.43}}`
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	user = 2 // worker
	request(`{"apiKey":"test-worker-secret"}`, 403)
	user = 3 // unrelated owner, only an inherited key
	request(`{"ownerAccountId":10}`, 400)
	wsExec(t, tdb, `INSERT INTO ai_account_settings(owner_account_id,base_url) VALUES(20,?)`, fallback.BaseURL)
	request(`{"apiKey":"   "}`, 400)
	user = 1
	for _, invalid := range []string{
		`{"provider":"openrouter","baseUrl":"https://other.example/v1"}`,
		`{"provider":"aitunnel"}`,
		`{"provider":"odirouter","apiKey":"test-draft-secret"}`,
		`{"provider":"custom","baseUrl":"https://other.example/v1","apiKey":"test-draft-secret"}`,
		`{"apiKey":"••••"}`, `{`,
	} {
		request(invalid, 400)
	}
	if calls != 0 {
		t.Fatal("invalid request reached the provider")
	}
	user = 4 // branch admin shares owner's connection
	got := request(`{}`, 200)
	if calls != 1 || got.Provider != "openrouter" || got.Currency != "USD" || got.Amount != 74.75 || got.Low || got.Budget != nil {
		t.Fatalf("unexpected company balance: %+v", got)
	}

	user = 3
	previousBuilder := buildAIVPNTransport
	t.Cleanup(func() { buildAIVPNTransport = previousBuilder })
	buildAIVPNTransport = func(key string, ownerID int) (http.RoundTripper, error) {
		if key != "socks5://proxy.example:1080" || ownerID != 20 {
			t.Fatal("wrong owner or VPN settings")
		}
		return aiTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.Method != http.MethodGet || r.URL.String() != "https://api.aitunnel.ru/v1/aitunnel/balance" ||
				r.Header.Get("Authorization") != "Bearer test-draft-secret" {
				t.Fatal("incorrect AITUNNEL draft request")
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"balance":"4999.55","budget":0}`))}, nil
		}), nil
	}
	got = request(`{"provider":"aitunnel","model":"","apiKey":"test-draft-secret","vpnMode":"vpn","vpnKey":"socks5://proxy.example:1080"}`, 200)
	if got.Provider != "aitunnel" || got.Currency != "RUB" || got.Amount != 4999.55 || !got.Low || got.Budget == nil || *got.Budget != 0 {
		t.Fatalf("unexpected draft balance: %+v", got)
	}
	after, err := aiConfigForOwner(20)
	if err != nil || after.OwnAPIKey || after.APIKey != fallback.APIKey || after.BaseURL != fallback.BaseURL || after.VPNKey != "" {
		t.Fatal("balance request modified the saved settings")
	}
}

func TestAIBalanceRejectsProviderErrors(t *testing.T) {
	aiSettingsTestDB(t)
	aiConfigSnapshot.Store(&aiConfig{BaseURL: aiProviderURLs["openrouter"]})
	user := 1
	router := aiSettingsTestRouter(&user)
	const path = "/settings/ai/balance"
	router.POST(path, getAIBalance)
	for _, test := range []struct {
		status int
		body   string
	}{
		{0, ""}, {302, ""}, {401, `{"error":{"message":"private detail"}}`}, {403, "private detail"},
		{429, "private detail"}, {500, "private detail"}, {200, "private detail"},
		{200, `{"data":{"total_usage":0,"total_credits":0}}` + strings.Repeat(" ", 64<<10)},
	} {
		calls := 0
		aiSettingsClient = &http.Client{Transport: aiTestTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			if test.status == 0 {
				return nil, errors.New("private detail")
			}
			return &http.Response{
				StatusCode: test.status,
				Header:     http.Header{"Location": []string{"https://other.example/"}},
				Body:       io.NopCloser(strings.NewReader(test.body)),
			}, nil
		})}
		r := aiSettingsTestRequest(router, http.MethodPost, path, `{"apiKey":"private-key"}`)
		if calls != 1 || r.Code != 502 || strings.Contains(r.Body.String(), "private") || !strings.Contains(r.Body.String(), `"error":`) {
			t.Fatalf("unsafe provider failure for %d: %d %s", test.status, r.Code, r.Body.String())
		}
		if test.status == 403 && !strings.Contains(r.Body.String(), "администратору") {
			t.Error("missing guidance for an OpenRouter key without billing access")
		}
	}
}

func TestAIBalanceNumbers(t *testing.T) {
	for _, body := range []string{`null`, `{}`, `{"balance":null}`, `{"balance":1e999}`, `{"balance":false}`, `{"balance":"NaN"}`, `{"balance":1,"budget":"unknown"}`} {
		if _, err := parseAIBalance("aitunnel", []byte(body)); err == nil {
			t.Errorf("accepted malformed balance: %s", body)
		}
	}
	for _, body := range []string{`{}`, `{"data":{"total_credits":0}}`, `{"data":{"total_usage":0}}`, `{"data":{"total_credits":1e308,"total_usage":-1e308}}`} {
		if _, err := parseAIBalance("openrouter", []byte(body)); err == nil {
			t.Errorf("accepted malformed credits: %s", body)
		}
	}
	got, err := parseAIBalance("aitunnel", []byte(`{"balance":1}`))
	if err != nil || got.Low || got.Budget != nil || got.Amount != 1 {
		t.Fatalf("expected no budget: %+v %v", got, err)
	}
	got, err = parseAIBalance("openrouter", []byte(`{"data":{"total_credits":10,"total_usage":10.25}}`))
	if err != nil || !got.Low || got.Amount != -0.25 {
		t.Fatalf("negative balance lost: %+v %v", got, err)
	}
	got, err = parseAIBalance("openrouter", []byte(`{"data":{"total_credits":1.14,"total_usage":0.14}}`))
	if err != nil || got.Low || got.Amount != 1 {
		t.Fatalf("decimal balance at warning threshold: %+v %v", got, err)
	}
}
