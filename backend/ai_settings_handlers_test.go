package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func aiString(s string) *string { return &s }
func TestAIProviderKeyIsolation(t *testing.T) {
	cur := aiConfig{APIKey: "test-openai-private-key", Model: "test-model", BaseURL: aiProviderURLs["openai"]}
	cfg, err := resolveAISettings(cur, aiSettingsInput{Provider: "openai", Model: aiString("new-model")}, true)
	if err != nil || cfg.APIKey != cur.APIKey || cfg.Model != "new-model" {
		t.Fatalf("same-provider model change failed: %v", err)
	}
	for _, base := range []string{aiProviderURLs["openrouter"], "https://other.example/v1"} {
		if _, err := resolveAISettings(cur, aiSettingsInput{BaseURL: &base}, false); err == nil {
			t.Fatal("saved key must not travel to a different endpoint")
		}
	}
	cfg, err = resolveAISettings(cur, aiSettingsInput{Provider: "openrouter", APIKey: "new-test-key", Model: aiString("openai/test-model")}, true)
	if err != nil || cfg.BaseURL != aiProviderURLs["openrouter"] || cfg.APIKey != "new-test-key" {
		t.Fatalf("provider switch failed: %v", err)
	}
	for _, base := range []string{"javascript:alert(1)", "https://user:secret@host.example/v1", "https://host.example/v1?api_key=secret", "https://host.example/v1#key", "https://host.example/v1/chat/completions"} {
		if _, err := normalizeAIBase(base); err == nil {
			t.Errorf("accepted unsafe/malformed API URL %q", base)
		}
	}
	for _, model := range []string{"", "model name", "model\nnext"} {
		if _, err := resolveAISettings(cur, aiSettingsInput{Model: &model}, true); err == nil {
			t.Error("invalid model accepted")
		}
	}
	if _, err := resolveAISettings(cur, aiSettingsInput{Provider: "openrouter", BaseURL: aiString(cur.BaseURL), APIKey: "test"}, true); err == nil {
		t.Fatal("provider/URL mismatch accepted")
	}
}

func TestAIModelCatalogFormats(t *testing.T) {
	for _, body := range []string{
		`{"data":[{"id":"vision","name":"Vision","context_length":200000,"input_modalities":["text","image"],"category":"llm"},{"id":"image-only","category":"image"}],"total":1}`,
		`{"data":[{"id":"vision","name":"Vision","context_length":200000,"architecture":{"input_modalities":["text","image"],"output_modalities":["text"]}},{"id":"image-only","architecture":{"output_modalities":["image"]}}]}`,
	} {
		models, _, err := parseAIModelCatalog([]byte(body))
		if err != nil || len(models) != 1 || !models[0].Vision || models[0].ContextLength != 200000 {
			t.Fatalf("catalog parse failed: %v %+v", err, models)
		}
	}
	for _, body := range []string{`{}`, `not-json`, `{"data":null}`} {
		if _, _, err := parseAIModelCatalog([]byte(body)); err == nil {
			t.Fatal("malformed catalog accepted")
		}
	}
}

type aiTestTransport func(*http.Request) (*http.Response, error)

func (f aiTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func aiSettingsTestDB(t *testing.T) *sql.DB {
	t.Helper()
	previousDB, previousClient, previousConfig := db, aiSettingsClient, aiConfigSnapshot.Load()
	tdb, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	tdb.SetMaxOpenConns(1)
	db = tdb
	t.Cleanup(func() {
		db = previousDB
		aiSettingsClient = previousClient
		aiConfigSnapshot.Store(previousConfig)
		tdb.Close()
	})
	wsExec(t, tdb, `CREATE TABLE users(id INTEGER PRIMARY KEY,account_id INTEGER,owner_account_id INTEGER,workspace_id INTEGER,data_account_id INTEGER,username TEXT,role TEXT)`)
	wsExec(t, tdb, `INSERT INTO users VALUES
		(1,10,10,0,10,'owner','owner'),
		(2,10,10,2,100002,'cashier','worker'),
		(3,20,20,0,20,'other-owner','owner'),
		(4,10,10,2,100002,'manager','branch_admin')`)
	wsExec(t, tdb, `CREATE TABLE ai_settings(id INTEGER PRIMARY KEY,api_key TEXT,model TEXT,base_url TEXT,updated_at TEXT)`)
	wsExec(t, tdb, `CREATE TABLE ai_account_settings (
		owner_account_id INTEGER PRIMARY KEY,
		api_key TEXT NOT NULL DEFAULT '',
		model TEXT NOT NULL DEFAULT '',
		base_url TEXT NOT NULL DEFAULT '',
		vpn_mode TEXT NOT NULL DEFAULT 'default',
		vpn_key TEXT NOT NULL DEFAULT '',
		updated_at TEXT NOT NULL DEFAULT ''
	)`)
	return tdb
}

func aiSettingsTestRouter(userID *int) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(func(c *gin.Context) { c.Set("authedUserID", *userID) })
	router.GET("/settings/ai", getAISettings)
	router.PUT("/settings/ai", setAISettings)
	router.POST("/settings/ai/test", testAISettings)
	router.POST("/settings/ai/models", getAIModels)
	router.POST("/ai/expense/parse", parseExpenseAI)
	return router
}

func aiSettingsTestRequest(router *gin.Engine, method, path, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	router.ServeHTTP(w, r)
	return w
}

func TestAISettingsDraftSaveAndRestart(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	cfg := aiConfig{APIKey: "test-private-initial-key", Model: "initial-model", BaseURL: aiProviderURLs["openai"]}
	aiConfigSnapshot.Store(&cfg)
	calls := 0
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		body := `{"choices":[{"message":{"content":"OK"}}]}`
		if strings.Contains(r.URL.Path, "/models") {
			if r.URL.String() != aiProviderURLs["openai"]+"/models" || r.Header.Get("Authorization") != "Bearer "+cfg.APIKey {
				t.Error("wrong catalog URL or credentials")
			}
			body = `{"data":[{"id":"new-model","category":"llm","input_modalities":["image","text"]}],"total":101}`
		} else {
			if r.URL.String() != aiProviderURLs["openrouter"]+"/chat/completions" || r.Header.Get("Authorization") != "Bearer test-new-provider-key" {
				t.Error("draft sent to the wrong provider/key")
			}
			var payload map[string]any
			json.NewDecoder(r.Body).Decode(&payload)
			if payload["model"] != "draft-model" {
				t.Error("test ignored draft model")
			}
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})}
	user := 1
	router := aiSettingsTestRouter(&user)
	request := func(method, path, body string) *httptest.ResponseRecorder {
		return aiSettingsTestRequest(router, method, path, body)
	}
	result := request("GET", "/settings/ai", "")
	if result.Code != 200 || strings.Contains(result.Body.String(), cfg.APIKey) {
		t.Fatal("settings exposed full key")
	}
	user = 2
	for _, path := range []string{"/settings/ai/test", "/settings/ai/models"} {
		if r := request("POST", path, `{}`); r.Code != 403 {
			t.Fatal("cashier could access provider")
		}
	}
	user = 1
	result = request("POST", "/settings/ai/test", `{"provider":"openrouter","baseUrl":"https://openrouter.ai/api/v1","model":"draft-model"}`)
	if result.Code != 400 || calls != 0 {
		t.Fatal("saved key was allowed for a different provider")
	}
	draft := `{"provider":"openrouter","baseUrl":"https://openrouter.ai/api/v1","model":"draft-model","apiKey":"test-new-provider-key"}`
	result = request("POST", "/settings/ai/test", draft)
	if result.Code != 200 || !strings.Contains(result.Body.String(), `"ok":true`) {
		t.Fatalf("draft test failed %s", result.Body.String())
	}
	if currentAIConfig() != cfg || wsCount(t, tdb, "SELECT count(*) FROM ai_account_settings") != 0 {
		t.Fatal("testing a draft changed active/saved settings")
	}
	result = request("POST", "/settings/ai/models", `{"provider":"openai","query":"new"}`)
	if result.Code != 200 || !strings.Contains(result.Body.String(), `"vision":true`) {
		t.Fatalf("catalog failed: %s", result.Body.String())
	}
	previousTransport := aiSettingsClient.Transport
	aiSettingsClient.Transport = aiTestTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader(`{"error":{"message":"invalid test-private-initial-key"}}`)), Header: make(http.Header)}, nil
	})
	result = request("POST", "/settings/ai/models", `{}`)
	if result.Code != 502 || strings.Contains(result.Body.String(), cfg.APIKey) {
		t.Fatal("provider rejection leaked a key or became an app-auth failure")
	}
	aiSettingsClient.Transport = previousTransport
	result = request("PUT", "/settings/ai", draft)
	if result.Code != 200 || currentAIConfig() != cfg {
		t.Fatal("save failed or overwrote server defaults")
	}
	aiConfigSnapshot.Store(nil)
	applyAISettingsFromDB()
	saved, err := aiConfigForOwner(10)
	if err != nil || saved.Model != "draft-model" || saved.BaseURL != aiProviderURLs["openrouter"] || saved.APIKey != "test-new-provider-key" {
		t.Fatal("saved connection did not survive reload")
	}
}

func TestAIExpenseUsesSavedConnection(t *testing.T) {
	previous := aiConfigSnapshot.Load()
	t.Cleanup(func() { aiConfigSnapshot.Store(previous) })
	t.Setenv("OPENAI_API_KEY", "wrong-environment-key")
	t.Setenv("OPENAI_MODEL", "wrong-environment-model")
	t.Setenv("OPENROUTER_BASE_URL", "http://127.0.0.1:1")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer saved-runtime-key" {
			t.Error("expense parser ignored selected provider/key")
		}
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		if body["model"] != "selected-model" {
			t.Error("expense parser ignored selected model")
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"{\"name\":\"Test\",\"amount\":25}"}}]}`)
	}))
	defer server.Close()
	cfg := aiConfig{APIKey: "saved-runtime-key", Model: "selected-model", BaseURL: server.URL + "/v1"}
	aiConfigSnapshot.Store(&cfg)
	result, err := callOpenAIExpenseParser(context.Background(), currentAIConfig(), "Test expense 25")
	if err != nil || result.Amount != 25 {
		t.Fatalf("configured expense parser failed: %v %+v", err, result)
	}
}

func TestAIProviderMigration(t *testing.T) {
	aiSettingsTestDB(t)
	cfg := aiConfig{BaseURL: aiProviderURLs["odirouter"], APIKey: "private-old-router-key", Model: "legacy"}
	aiConfigSnapshot.Store(&cfg)
	user := 1
	router := aiSettingsTestRouter(&user)
	calls := 0
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.URL.String() != aitunnelPublicModels || req.Header.Get("Authorization") != "" {
			t.Fatal("credentials sent during provider migration")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"test-model":{"modalities":{"input":["text"],"output":["text"]}}}`))}, nil
	})}
	saved := aiSettingsTestRequest(router, "GET", "/settings/ai", "")
	if saved.Code != 200 || !strings.Contains(saved.Body.String(), "odirouter") || strings.Contains(saved.Body.String(), cfg.APIKey) {
		t.Fatal("old settings not safely visible")
	}
	for _, request := range []struct{ path, body string }{
		{"test", `{}`}, {"models", `{}`}, {"test", `{"provider":"aitunnel","model":"test-model"}`},
		{"test", `{"provider":"aitunnel","apiKey":"sk-aitunnel-mgmt-fake"}`},
		{"test", `{"provider":"openrouter","apiKey":"sk-aitunnel-fake"}`},
	} {
		if r := aiSettingsTestRequest(router, "POST", "/settings/ai/"+request.path, request.body); r.Code != 400 || calls != 0 {
			t.Fatal("unsafe request accepted")
		}
	}
	r := aiSettingsTestRequest(router, "POST", "/settings/ai/models", `{"provider":"aitunnel"}`)
	if r.Code != 200 || calls != 1 || !strings.Contains(r.Body.String(), "test-model") {
		t.Fatalf("public catalog failed: %s", r.Body.String())
	}
	if r := aiSettingsTestRequest(router, "PUT", "/settings/ai", `{"provider":"aitunnel","apiKey":"sk-aitunnel-fake","model":"test-model"}`); r.Code != 200 {
		t.Fatal("failed to migrate provider")
	}
}

func TestAICompanyBillingFlow(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	wsExec(t, tdb, aiLimitsSchema)
	wsExec(t, tdb, aiUsageSchema)
	aiConfigSnapshot.Store(&aiConfig{BaseURL: aiProviderURLs["openai"], Model: "gpt-4o-mini"})
	id := 1
	router := aiSettingsTestRouter(&id)
	router.GET("/settings/ai/usage", getAIUsage)
	router.POST("/settings/ai/balance", getAIBalance)
	router.PUT("/settings/ai/limits", setAILimits)
	modelCalls := 0
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("Authorization") != "Bearer sk-aitunnel-test" {
			t.Fatal("wrong API key")
		}
		body := `{"balance":123.45,"budget":40.5}`
		switch req.URL.String() {
		case aiProviderURLs["aitunnel"] + "/chat/completions":
			modelCalls++
			body = `{"choices":[{"message":{"content":"OK"}}],"usage":{"cost_rub":"1.20","prompt_tokens":12,"completion_tokens":2}}`
		case aiProviderURLs["aitunnel"] + "/aitunnel/balance":
			if req.Method != "GET" {
				t.Fatal("wrong balance method")
			}
		default:
			t.Fatal("wrong provider endpoint")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	request := func(method, path, payload string) string {
		t.Helper()
		result := aiSettingsTestRequest(router, method, "/settings/ai"+path+"?accountId=20", payload)
		if result.Code != 200 || strings.Contains(result.Body.String(), "sk-aitunnel-test") {
			t.Fatalf("%s %s failed: %s", method, path, result.Body)
		}
		return result.Body.String()
	}
	request("PUT", "", `{"provider":"aitunnel","model":"claude-sonnet-4.6","apiKey":"sk-aitunnel-test","accountId":20}`)
	request("PUT", "/limits", `{"dailyRub":1,"monthlyRub":0,"accountId":20}`)
	if got := request("POST", "/test", `{}`); !strings.Contains(got, `"ok":true`) {
		t.Fatal(got)
	}
	if got := request("POST", "/test", `{}`); !strings.Contains(got, "дневной лимит") {
		t.Fatal(got)
	}
	if got := request("POST", "/balance", `{}`); !strings.Contains(got, `"amount":123.45`) || !strings.Contains(got, `"budget":40.5`) {
		t.Fatal(got)
	}
	if modelCalls != 1 {
		t.Fatal("extra billable requests")
	}
	var stats aiUsageReport
	if err := json.Unmarshal([]byte(request("GET", "/usage", "")), &stats); err != nil || stats.Total.Calls != 1 || stats.Total.TotalTokens != 14 || stats.Today.CostRub == nil || *stats.Today.CostRub != 1.20 {
		t.Fatal("charge or token count missing")
	}
	id = 3
	if got := request("GET", "/usage", ""); strings.Contains(got, "claude-sonnet") {
		t.Fatal("usage visible outside company")
	}
}
