package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestAITenantVPNConnection(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	t.Setenv("AI_PROXY_URL", "")
	fallback := aiConfig{APIKey: "test-server-fallback-key", Model: "server-model", BaseURL: aiProviderURLs["odirouter"]}
	wsExec(t, tdb, "INSERT INTO ai_settings(id, api_key, model, base_url) VALUES(1, ?, ?, ?)", fallback.APIKey, fallback.Model, fallback.BaseURL)
	applyAISettingsFromDB()

	const apiKey = "test-owner-provider-key"
	const password = "test-vpn-password"
	const vpnKey = "socks5://test-user:" + password + "@proxy.example:1080"
	var draft = `{"provider":"odirouter","model":"initial-owner-model","apiKey":"` + apiKey + `","vpnMode":"vpn","vpnKey":"` + vpnKey + `"}`
	previousBuilder := buildAIVPNTransport
	t.Cleanup(func() { buildAIVPNTransport = previousBuilder })
	directCalls, vpnCalls := 0, 0
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(_ *http.Request) (*http.Response, error) {
		directCalls++
		return nil, errors.New("unexpected direct connection")
	})}
	blocked := false
	expectedModel := "initial-owner-model"
	buildAIVPNTransport = func(key string, ownerID int) (http.RoundTripper, error) {
		if key != vpnKey || ownerID != 10 {
			t.Error("transport did not receive the selected owner's configuration")
		}
		return aiTestTransport(func(r *http.Request) (*http.Response, error) {
			vpnCalls++
			if r.URL.Hostname() != "api.odirouter.ai" || r.Header.Get("Authorization") != "Bearer "+apiKey {
				t.Error("VPN transport received the wrong provider or API key")
			}
			if blocked {
				return nil, errors.New("temporary VPN error: " + vpnKey)
			}
			var body string
			switch {
			case r.Method == "GET" && r.URL.Path == "/v1/models/catalog":
				if r.URL.Query().Get("keyword") != "fixture" {
					t.Error("catalog request omitted the model search")
				}
				body = `{"data":[{"id":"fixture-model","input_modalities":["text","image"],"category":"llm"}],"total":1}`
			case r.Method == "POST" && r.URL.Path == "/v1/chat/completions":
				var request struct {
					Model string `json:"model"`
				}
				if json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != expectedModel {
					t.Error("VPN request used the wrong model")
				}
				body = `{"choices":[{"message":{"content":"{\"name\":\"Уборка\",\"amount\":25,\"category\":\"household\"}"}}]}`
			default:
				t.Error("unexpected request through VPN")
				return nil, errors.New("unexpected VPN request")
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
		}), nil
	}

	user := 1
	router := aiSettingsTestRouter(&user)
	request := func(method, path, body string, status int) string {
		t.Helper()
		result := aiSettingsTestRequest(router, method, path, body)
		response := result.Body.String()
		for _, secret := range []string{apiKey, password, vpnKey, fallback.APIKey} {
			if strings.Contains(response, secret) {
				t.Fatalf("%s %s disclosed a credential", method, path)
			}
		}
		if result.Code != status {
			t.Fatalf("%s %s got %d, expected %d: %s", method, path, result.Code, status, response)
		}
		return response
	}
	settings := func() map[string]any {
		t.Helper()
		response := request("GET", "/settings/ai?ownerAccountId=10", "", 200)
		var value map[string]any
		if err := json.Unmarshal([]byte(response), &value); err != nil {
			t.Fatalf("invalid settings response: %v", err)
		}
		return value
	}

	// A tenant-controlled VPN may only carry an explicitly supplied or saved tenant API key.
	request("POST", "/settings/ai/test", `{"vpnMode":"vpn","vpnKey":"`+vpnKey+`"}`, 400)
	if vpnCalls != 0 || directCalls != 0 {
		t.Fatal("the server fallback API key was sent to a tenant-controlled connection")
	}
	if reply := request("POST", "/settings/ai/test", draft, 200); !strings.Contains(reply, `"ok":true`) {
		t.Fatalf("draft model did not respond: %s", reply)
	}
	catalogDraft := strings.TrimSuffix(draft, "}") + `,"query":"fixture"}`
	if reply := request("POST", "/settings/ai/models", catalogDraft, 200); !strings.Contains(reply, `"vision":true`) {
		t.Fatalf("VPN catalog response was not returned: %s", reply)
	}
	if vpnCalls != 2 || wsCount(t, tdb, "SELECT count(*) FROM ai_account_settings") != 0 {
		t.Fatal("draft did not use VPN exclusively or changed saved settings")
	}

	request("PUT", "/settings/ai?ownerAccountId=20", draft, 200)
	cfg, err := aiConfigForOwner(10)
	if err != nil || cfg.OwnerID != 10 || cfg.APIKey != apiKey || !cfg.OwnAPIKey || cfg.VPNMode != "vpn" || cfg.VPNKey != vpnKey {
		t.Fatal("the owner's saved configuration did not survive a reload")
	}
	state := settings()
	if state["scope"] != "account" || state["hasVPNKey"] != true || state["hasOwnAPIKey"] != true || state["vpnMode"] != "vpn" {
		t.Fatal("settings did not expose VPN status and API key provenance")
	}

	user = 3
	state = settings()
	if state["model"] != fallback.Model || state["hasVPNKey"] == true || state["hasOwnAPIKey"] == true {
		t.Fatal("another company inherited the saved owner VPN or API key")
	}
	request("PUT", "/settings/ai?ownerAccountId=10", `{"model":"other-company-model","ownerAccountId":10,"vpnMode":"direct"}`, 200)
	other, err := aiConfigForOwner(20)
	if err != nil || other.Model != "other-company-model" || other.VPNKey != "" || other.OwnAPIKey {
		t.Fatal("the other company's settings were not saved in isolation")
	}
	user = 4 // a point administrator from company 10 sees and updates the company's settings
	if settings()["model"] != "initial-owner-model" {
		t.Fatal("a second company overwrote the original configuration")
	}
	request("PUT", "/settings/ai", `{"model":"fixture-model"}`, 200)
	expectedModel = "fixture-model"

	user = 2
	request("GET", "/settings/ai", "", 403)
	if reply := request("POST", "/ai/expense/parse", `{"text":"Уборка 25"}`, 200); !strings.Contains(reply, `"amount":25`) {
		t.Fatalf("expense request did not use the saved model and VPN: %s", reply)
	}
	blocked = true
	request("POST", "/ai/expense/parse", `{"text":"Уборка 25"}`, 400)
	user = 1
	if reply := request("POST", "/settings/ai/test", `{}`, 200); !strings.Contains(reply, `"ok":false`) {
		t.Fatalf("VPN failure was not reported: %s", reply)
	}
	if vpnCalls != 5 || directCalls != 0 {
		t.Fatalf("expected draft and runtime requests via VPN, got %d VPN and %d direct", vpnCalls, directCalls)
	}

	request("PUT", "/settings/ai", `{"vpnMode":"direct","removeVPNKey":true}`, 200)
	cfg, err = aiConfigForOwner(10)
	if err != nil || cfg.VPNKey != "" || cfg.VPNMode != "direct" || cfg.Model != expectedModel || cfg.APIKey != apiKey {
		t.Fatal("removal lost the requested direct mode or unrelated model settings")
	}
	if settings()["hasVPNKey"] != false {
		t.Fatal("deleted key is still advertised to the browser")
	}
}
