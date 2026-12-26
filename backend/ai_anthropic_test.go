package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func anthropicTestConfig() aiConfig {
	return aiConfig{BaseURL: "https://api.anthropic.com/v1", Model: "claude-test", APIKey: "test-key-not-valid"}
}

// Intercept the application transports in memory. No sockets or real keys.
func stubAnthropic(t *testing.T, answer func(*http.Request) string) {
	t.Helper()
	oldClient, oldTransport := aiSettingsClient, aiDirectTransport
	t.Cleanup(func() { aiSettingsClient, aiDirectTransport = oldClient, oldTransport })
	transport := &http.Transport{TLSNextProto: make(map[string]func(string, *tls.Conn) http.RoundTripper)}
	transport.RegisterProtocol("https", aiTestTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Host != "api.anthropic.com" || req.Header.Get("Authorization") != "" ||
			req.Header.Get("X-Api-Key") != anthropicTestConfig().APIKey || req.Header.Get("Anthropic-Version") == "" {
			t.Fatal("unexpected Anthropic endpoint or credentials")
		}
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(answer(req)))}, nil
	}))
	aiSettingsClient = &http.Client{Transport: transport}
	aiDirectTransport = transport
}

func TestAnthropicSettingsAndCatalog(t *testing.T) {
	cfg := anthropicTestConfig()
	if aiProvider(cfg.BaseURL) != "anthropic" {
		t.Fatal("Anthropic provider not registered")
	}
	stubAnthropic(t, func(req *http.Request) string {
		if req.Method == "GET" && req.URL.Path == "/v1/models" && req.URL.Query().Get("limit") == "1000" {
			return `{"data":[{"id":"claude-test","display_name":"Claude Test","max_input_tokens":200000,"capabilities":{"image_input":{"supported":true}}},{"id":"claude-text","display_name":"Text","capabilities":{"image_input":{"supported":false}}}]}`
		}
		var payload map[string]any
		if req.Method != "POST" || req.URL.Path != "/v1/messages" || json.NewDecoder(req.Body).Decode(&payload) != nil ||
			payload["model"] != cfg.Model || payload["max_tokens"] != float64(16) {
			t.Fatal("unexpected Anthropic test request")
		}
		return `{"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"O"},{"type":"text","text":"K"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":5,"cache_creation_input_tokens":1}}`
	})
	ctx := context.Background()
	data, err := aiSettingsRequest(ctx, cfg, "GET", "/models", nil)
	if err != nil {
		t.Fatal(err)
	}
	models, _, err := parseAIModelCatalog(data)
	if err != nil || len(models) != 2 || models[0].ID != cfg.Model || models[0].Name != "Claude Test" || !models[0].Vision || models[0].ContextLength != 200000 || models[1].Vision {
		t.Fatalf("unexpected catalog: %+v, %v", models, err)
	}
	body := map[string]any{"model": cfg.Model, "messages": []map[string]string{{"role": "user", "content": "Reply OK."}}, "max_tokens": 16}
	data, err = aiSettingsRequest(ctx, cfg, "POST", "/chat/completions", body)
	if err != nil {
		t.Fatal(err)
	}
	var reply openAIResponse
	var usage struct {
		Usage map[string]int `json:"usage"`
	}
	if json.Unmarshal(data, &reply) != nil || len(reply.Choices) != 1 || reply.Choices[0].Message.Content != "OK" || strings.Contains(string(data), "private") {
		t.Fatal("test reply did not contain exactly the visible text")
	}
	if json.Unmarshal(data, &usage) != nil || usage.Usage["prompt_tokens"] != 16 || usage.Usage["completion_tokens"] != 2 || usage.Usage["total_tokens"] != 18 {
		t.Fatal("incorrect token usage")
	}
}

func TestAnthropicTextAndReceipt(t *testing.T) {
	cfg := anthropicTestConfig()
	stubAnthropic(t, func(req *http.Request) string {
		var payload struct {
			System   string `json:"system"`
			Messages []struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
			Temperature *float64 `json:"temperature"`
			MaxTokens   int      `json:"max_tokens"`
		}
		if req.Method != "POST" || req.URL.Path != "/v1/messages" || json.NewDecoder(req.Body).Decode(&payload) != nil ||
			!strings.Contains(payload.System, "JSON") || len(payload.Messages) != 1 || payload.Messages[0].Role != "user" || payload.MaxTokens <= 0 || payload.Temperature != nil {
			t.Fatal("unexpected Claude message")
		}
		var text string
		if json.Unmarshal(payload.Messages[0].Content, &text) == nil {
			if !strings.Contains(text, "Delivery") {
				t.Error("lost original text")
			}
			return `{"content":[{"type":"text","text":"{\"name\":\"Delivery\",\"amount\":25}"}],"stop_reason":"end_turn"}`
		}
		var parts []struct {
			Type   string
			Source map[string]string
		}
		if json.Unmarshal(payload.Messages[0].Content, &parts) != nil || len(parts) != 2 || parts[0].Type != "text" || parts[1].Type != "image" ||
			parts[1].Source["type"] != "base64" || parts[1].Source["media_type"] != "image/png" || parts[1].Source["data"] != "YQ==" {
			t.Fatal("unexpected image block")
		}
		return `{"content":[{"type":"text","text":"{\"items\":[{\"name\":\"Milk\",\"price\":50}],\"total\":50}"}],"stop_reason":"end_turn"}`
	})
	expense, err := callOpenAIExpenseParser(context.Background(), cfg, "Delivery 25")
	if err != nil || expense.Amount != 25 {
		t.Fatalf("expense parse: %v, %v", expense, err)
	}
	receipt, err := callReceiptVisionParser(cfg, receiptParseRequest{Image: "data:image/png;base64,YQ=="})
	if err != nil || receipt.Total != 50 || len(receipt.Items) != 1 || receipt.Items[0].Name != "Milk" {
		t.Fatalf("photo parse: %v, %v", receipt, err)
	}
}

func TestAnthropicRejectsUnusableReplies(t *testing.T) {
	for _, raw := range []string{
		`{"content":[]}`,
		`{"content":[{"type":"thinking","thinking":"not a final answer"}]}`,
		`{"content":[{"type":"text","text":"{}"}],"stop_reason":"max_tokens"}`,
		`{"content":[{"type":"text","text":"{}"}],"stop_reason":"refusal"}`,
		`not JSON`,
	} {
		resp := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(raw))}
		if _, err := anthropicResponse(resp); err == nil {
			t.Errorf("accepted unusable reply: %s", raw)
		}
	}
}

func TestAnthropicConversation(t *testing.T) {
	stubAnthropic(t, func(req *http.Request) string {
		var parsed struct {
			System   string                           `json:"system"`
			Messages []struct{ Role, Content string } `json:"messages"`
		}
		if json.NewDecoder(req.Body).Decode(&parsed) != nil || parsed.System == "" || len(parsed.Messages) != 3 ||
			parsed.Messages[0].Role != "user" || parsed.Messages[0].Content != "Чеки" ||
			parsed.Messages[1].Role != "assistant" || parsed.Messages[1].Content != "За сегодня 10 чеков" ||
			parsed.Messages[2].Role != "user" || !strings.Contains(parsed.Messages[2].Content, "А вчера?") {
			t.Fatal("conversation roles or history lost")
		}
		return `{"content":[{"type":"text","text":"Вчера 15 чеков"}],"stop_reason":"end_turn"}`
	})
	history := []aiWarehouseAskMessage{{Role: "bot", Text: "Начало обрезанной истории"}, {Role: "user", Text: "Чеки"}, {Role: "bot", Text: "За сегодня 10 чеков"}}
	answer, err := callSmartAssistant(context.Background(), anthropicTestConfig(), "А вчера?", nil, history, nil)
	if err != nil || answer != "Вчера 15 чеков" {
		t.Fatalf("conversation: %q, %v", answer, err)
	}
}
