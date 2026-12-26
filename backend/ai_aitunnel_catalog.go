package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"
)

const aitunnelPublicModels = "https://api.aitunnel.ru/public/aitunnel/models/chat"

func aitunnelCatalog(ctx context.Context, cfg aiConfig) ([]aiCatalogModel, error) {
	if aiProvider(cfg.BaseURL) != "aitunnel" {
		return nil, errors.New("Проверьте адрес AITUNNEL.")
	}
	if models := publicAITunnelModels(ctx, cfg); len(models) != 0 {
		return models, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	// The compatible endpoint requires a key and does not publish prices.
	if !cfg.OwnAPIKey || cfg.APIKey == "" {
		return nil, errors.New("Каталог AITUNNEL временно недоступен. Можно указать ID модели вручную.")
	}
	data, err := aiSettingsRequest(ctx, cfg, http.MethodGet, "/models", nil)
	if err != nil {
		return nil, err
	}
	models, _, err := parseAIModelCatalog(data)
	return models, err
}

func publicAITunnelModels(ctx context.Context, cfg aiConfig) []aiCatalogModel {
	// Leave time for the authenticated fallback if the public directory stalls.
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, aitunnelPublicModels, nil)
	if err != nil {
		return nil
	}
	// No Authorization header. Both endpoints still use the chosen VPN route.
	resp, err := doAIRequestWithClient(req, cfg, aiSettingsClient)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 12<<20))
	if err != nil {
		return nil
	}
	var catalog map[string]json.RawMessage
	if json.Unmarshal(data, &catalog) != nil {
		return nil
	}
	models := make([]aiCatalogModel, 0, len(catalog))
	for id, entry := range catalog {
		// In the chat group prices are in RUB per million tokens.
		// https://aitunnel.ru/docs/models
		var m struct {
			Name       string            `json:"name"`
			Hidden     bool              `json:"hidden"`
			Context    int               `json:"context_size"`
			Prompt     *float64          `json:"prompt_cost"`
			Completion *float64          `json:"completion_cost"`
			Tiers      []json.RawMessage `json:"price_tiers"`
			Modalities struct {
				Input  []string `json:"input"`
				Output []string `json:"output"`
			} `json:"modalities"`
		}
		if id == "" || len(id) > 250 || strings.ContainsAny(id, " \t\r\n") || json.Unmarshal(entry, &m) != nil ||
			m.Hidden || !slices.Contains(m.Modalities.Input, "text") || !slices.Contains(m.Modalities.Output, "text") {
			continue
		}
		if strings.TrimSpace(m.Name) == "" {
			m.Name = id
		}
		if m.Prompt != nil && *m.Prompt < 0 {
			m.Prompt = nil
		}
		if m.Completion != nil && *m.Completion < 0 {
			m.Completion = nil
		}
		models = append(models, aiCatalogModel{
			ID: id, Name: m.Name, ContextLength: max(0, m.Context),
			Vision:   slices.Contains(m.Modalities.Input, "image"),
			InputRub: m.Prompt, OutputRub: m.Completion, Tiered: len(m.Tiers) > 1,
		})
	}
	sort.Slice(models, func(i, j int) bool {
		a, b := strings.ToLower(models[i].Name), strings.ToLower(models[j].Name)
		if a == b {
			return models[i].ID < models[j].ID
		}
		return a < b
	})
	return models
}
