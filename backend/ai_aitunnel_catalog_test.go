package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestAITunnelCatalogPublic(t *testing.T) {
	previous := aiSettingsClient
	t.Cleanup(func() { aiSettingsClient = previous })
	const fixture = `{
		"z":{"name":"Vision","context_size":1000000,"prompt_cost":2.5,"completion_cost":20,
			"price_tiers":[{"min_prompt_tokens":0},{"min_prompt_tokens":32000}],
			"modalities":{"input":["text","image"],"output":["text"]}},
		"a":{"prompt_cost":0,"completion_cost":0,"modalities":{"input":["text"],"output":["text"]}},
		"b":{"prompt_cost":null,"modalities":{"input":["text"],"output":["text"]}},
		"hidden":{"hidden":true,"modalities":{"input":["text"],"output":["text"]}},
		"voice":{"modalities":{"input":["audio"],"output":["text"]}},
		"image":{"modalities":{"input":["text"],"output":["image"]}},
		"broken":true
	}`
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(req *http.Request) (*http.Response, error) {
		if req.Method != "GET" || req.URL.String() != "https://api.aitunnel.ru/public/aitunnel/models/chat" || req.Header.Get("Authorization") != "" || req.Body != nil {
			t.Fatal("public catalog request contained credentials or used the wrong endpoint")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(fixture))}, nil
	})}
	cfg := aiConfig{BaseURL: aiProviderURLs["aitunnel"]}
	models, err := aitunnelCatalog(context.Background(), cfg)
	if err != nil || len(models) != 3 {
		t.Fatalf("public catalog: %v %+v", err, models)
	}
	free, unknown, vision := models[0], models[1], models[2]
	if free.Name != "a" || free.InputRub == nil || *free.InputRub != 0 || free.Vision || free.Tiered ||
		unknown.Name != "b" || unknown.InputRub != nil || unknown.OutputRub != nil {
		t.Errorf("missing and zero prices or model names confused: %+v", models)
	}
	if vision.ID != "z" || vision.Name != "Vision" || !vision.Vision || !vision.Tiered || vision.ContextLength != 1000000 ||
		vision.InputRub == nil || *vision.InputRub != 2.5 || vision.OutputRub == nil || *vision.OutputRub != 20 {
		t.Errorf("missing model details: %+v", vision)
	}
}

func TestAITunnelCatalogVPNAndFallback(t *testing.T) {
	previousClient, previousBuilder := aiSettingsClient, buildAIVPNTransport
	t.Cleanup(func() { aiSettingsClient, buildAIVPNTransport = previousClient, previousBuilder })
	cfg := aiConfig{BaseURL: aiProviderURLs["aitunnel"], APIKey: "test-value", OwnerID: 10, OwnAPIKey: true, VPNMode: aiRouteVPN, VPNKey: "test-route"}
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(*http.Request) (*http.Response, error) {
		t.Fatal("VPN bypassed")
		return nil, errors.New("direct")
	})}
	var calls int
	buildAIVPNTransport = func(key string, ownerID int) (http.RoundTripper, error) {
		if key != cfg.VPNKey || ownerID != cfg.OwnerID {
			t.Fatal("wrong owner or route")
		}
		return aiTestTransport(func(req *http.Request) (*http.Response, error) {
			calls++
			if req.Method != "GET" || req.URL.Host != "api.aitunnel.ru" {
				t.Fatal("wrong catalog request")
			}
			switch calls {
			case 1:
				if req.URL.Path != "/public/aitunnel/models/chat" || req.Header.Get("Authorization") != "" {
					t.Fatal("unexpected public request")
				}
				return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
			case 2:
				if req.URL.Path != "/v1/models" || req.Header.Get("Authorization") != "Bearer "+cfg.APIKey {
					t.Fatal("unexpected fallback request")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[{"id":"demo"}]}`))}, nil
			default:
				t.Fatal("unexpected retry")
				return nil, errors.New("unexpected retry")
			}
		}), nil
	}
	models, err := aitunnelCatalog(context.Background(), cfg)
	if err != nil || calls != 2 || len(models) != 1 || models[0].ID != "demo" || models[0].InputRub != nil {
		t.Fatalf("fallback: %d %v %+v", calls, err, models)
	}
}

func TestAITunnelCatalogBeforeSavingKey(t *testing.T) {
	tdb := aiSettingsTestDB(t)
	aiConfigSnapshot.Store(&aiConfig{BaseURL: aiProviderURLs["openrouter"], APIKey: "test-inherited-secret"})
	user := 1
	router := aiSettingsTestRouter(&user)
	const fixture = `{
		"first":{"modalities":{"input":["text"],"output":["text"]}},
		"second":{"prompt_cost":5.5,"modalities":{"input":["text","image"],"output":["text"]}}
	}`
	aiSettingsClient = &http.Client{Transport: aiTestTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.String() != aitunnelPublicModels || req.Header.Get("Authorization") != "" {
			t.Fatal("the previous provider's API key must never be used on a new provider")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(fixture))}, nil
	})}
	w := aiSettingsTestRequest(router, "POST", "/settings/ai/models", `{"provider":"aitunnel","query":"SeCoNd"}`)
	result := w.Body.String()
	if w.Code != 200 || !strings.Contains(result, `"id":"second"`) || !strings.Contains(result, `"inputRub":5.5`) ||
		strings.Contains(result, "first") || wsCount(t, tdb, "SELECT count(*) FROM ai_account_settings") != 0 {
		t.Fatalf("public lookup changed settings or omitted model data: %d %s", w.Code, result)
	}
}
