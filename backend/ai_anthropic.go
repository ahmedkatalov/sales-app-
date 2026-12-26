package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// Keep the shared connection policy (including timeouts and VPN) and translate
// only the two operations the app uses. Never forward another provider's headers.
func anthropicRequest(req *http.Request, cfg aiConfig) (*http.Request, error) {
	if req.Body != nil {
		defer req.Body.Close()
	}
	var body io.Reader
	var path string
	switch {
	case req.Method == http.MethodGet && req.URL.Path == "/v1/models":
		// Anthropic returns 20 entries by default. Allow local search over the catalog.
		path = "/models?limit=1000"
	case req.Method == http.MethodPost && req.URL.Path == "/v1/chat/completions" && req.Body != nil:
		path = "/messages"
		data, err := anthropicMessageBody(req.Body)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(data)
	default:
		return nil, errors.New("Этот запрос не поддерживается API Anthropic.")
	}
	out, err := http.NewRequestWithContext(req.Context(), req.Method, cfg.BaseURL+path, body)
	if err != nil {
		return nil, errors.New("Некорректный адрес API Anthropic.")
	}
	out.Header.Set("Content-Type", "application/json")
	out.Header.Set("x-api-key", cfg.APIKey)
	out.Header.Set("anthropic-version", "2023-06-01")
	return out, nil
}

type anthropicMessage struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

// Only forward known Messages API parameters. Some Claude models reject
// temperature and the OpenAI response_format=json_object option.
func anthropicMessageBody(body io.Reader) ([]byte, error) {
	var input struct {
		Model     string             `json:"model"`
		MaxTokens int                `json:"max_tokens"`
		Messages  []anthropicMessage `json:"messages"`
	}
	if err := json.NewDecoder(body).Decode(&input); err != nil || input.Model == "" {
		return nil, errors.New("Не удалось подготовить запрос к Claude.")
	}
	if input.MaxTokens <= 0 {
		input.MaxTokens = 4096
	}
	var system []string
	var messages []anthropicMessage
	for _, msg := range input.Messages {
		if text, ok := msg.Content.(string); ok {
			if strings.TrimSpace(text) == "" {
				continue
			}
			if msg.Role == "system" {
				system = append(system, text)
				continue
			}
		} else {
			parts, ok := msg.Content.([]any)
			if !ok || len(parts) == 0 || msg.Role != "user" {
				return nil, errors.New("Неподдерживаемый формат сообщения для Claude.")
			}
			if err := anthropicImageParts(parts); err != nil {
				return nil, err
			}
		}
		// A bounded chat history can start mid-conversation.
		if msg.Role == "assistant" && len(messages) == 0 {
			continue
		}
		messages = append(messages, msg)
	}
	if len(messages) == 0 || messages[len(messages)-1].Role != "user" {
		return nil, errors.New("Введите сообщение для Claude.")
	}
	out := map[string]any{"model": input.Model, "max_tokens": input.MaxTokens, "messages": messages}
	if len(system) > 0 {
		out["system"] = strings.Join(system, "\n")
	}
	return json.Marshal(out)
}

// The app accepts only inline receipt photos. Do not fetch or forward a remote URL.
func anthropicImageParts(parts []any) error {
	for i, part := range parts {
		block, _ := part.(map[string]any)
		if block["type"] == "text" {
			continue
		}
		if block["type"] != "image_url" {
			return errors.New("Этот тип вложения не поддерживается Claude.")
		}
		image, _ := block["image_url"].(map[string]any)
		url, _ := image["url"].(string)
		header, data, ok := strings.Cut(strings.TrimSpace(url), ";base64,")
		if !ok || data == "" {
			return errors.New("Для распознавания в Claude прикрепите фотографию.")
		}
		switch header {
		case "data:image/jpeg", "data:image/png", "data:image/webp", "data:image/gif":
		default:
			return errors.New("Для Claude используйте фотографию JPEG, PNG, GIF или WebP.")
		}
		parts[i] = map[string]any{"type": "image", "source": map[string]string{
			"type": "base64", "media_type": strings.TrimPrefix(header, "data:"), "data": data,
		}}
	}
	return nil
}

// Translate only successful replies. The shared error path masks provider keys
// and handles billing, network and authorization failures for all providers.
func anthropicResponse(resp *http.Response) (*http.Response, error) {
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp, nil
	}
	defer resp.Body.Close()
	var result struct {
		Data []struct {
			ID           string `json:"id"`
			Display      string `json:"display_name"`
			MaxInput     int    `json:"max_input_tokens"`
			Capabilities struct {
				Image *struct {
					Supported bool `json:"supported"`
				} `json:"image_input"`
			} `json:"capabilities"`
		} `json:"data"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Model      string `json:"model"`
		StopReason string `json:"stop_reason"`
		Usage      struct {
			Input         int `json:"input_tokens"`
			Output        int `json:"output_tokens"`
			CacheRead     int `json:"cache_read_input_tokens"`
			CacheCreation int `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 12<<20)).Decode(&result); err != nil {
		return nil, errors.New("Не удалось прочитать ответ Anthropic.")
	}
	var out map[string]any
	if result.Data != nil {
		models := make([]map[string]any, 0, len(result.Data))
		for _, model := range result.Data {
			// Older catalogs omit capability flags. All current Claude models accept images.
			vision := strings.HasPrefix(model.ID, "claude-")
			if model.Capabilities.Image != nil {
				vision = model.Capabilities.Image.Supported
			}
			row := map[string]any{"id": model.ID, "name": model.Display, "context_length": model.MaxInput}
			if vision {
				row["input_modalities"] = []string{"text", "image"}
			}
			models = append(models, row)
		}
		out = map[string]any{"data": models}
	} else {
		switch result.StopReason {
		case "max_tokens", "model_context_window_exceeded":
			return nil, errors.New("Claude не завершил ответ. Разделите запрос на несколько частей.")
		case "refusal":
			return nil, errors.New("Claude отклонил запрос. Попробуйте переформулировать задачу.")
		}
		var text strings.Builder
		for _, block := range result.Content {
			if block.Type == "text" {
				text.WriteString(block.Text)
			}
		}
		if strings.TrimSpace(text.String()) == "" {
			return nil, errors.New("Claude не вернул текст ответа.")
		}
		prompt := result.Usage.Input + result.Usage.CacheCreation + result.Usage.CacheRead
		out = map[string]any{
			"model":   result.Model,
			"choices": []map[string]any{{"message": anthropicMessage{"assistant", text.String()}}},
			"usage":   map[string]int{"prompt_tokens": prompt, "completion_tokens": result.Usage.Output, "total_tokens": prompt + result.Usage.Output},
		}
	}
	data, err := json.Marshal(out)
	if err != nil {
		return nil, err
	}
	resp.Body = io.NopCloser(bytes.NewReader(data))
	resp.ContentLength = int64(len(data))
	if resp.Header != nil {
		resp.Header.Set("Content-Length", strconv.Itoa(len(data)))
	}
	return resp, nil
}
