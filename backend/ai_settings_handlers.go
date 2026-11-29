package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
)

type aiConfig struct {
	APIKey, Model, BaseURL string
	VPNMode, VPNKey        string
	OwnerID                int
	OwnAPIKey              bool
}

const (
	aiRouteDefault = "default"
	aiRouteDirect  = "direct"
	aiRouteVPN     = "vpn"
)

var aiConfigSnapshot atomic.Pointer[aiConfig]
var aiConfigSaveMu sync.Mutex
var aiSettingsClient = directHTTPClient(25 * time.Second)
var buildAIVPNTransport = newAIVPNTransport

var aiProviderURLs = map[string]string{
	"openrouter": "https://openrouter.ai/api/v1",
	"odirouter":  "https://api.odirouter.ai/v1",
	"openai":     "https://api.openai.com/v1",
}

func aiProvider(base string) string {
	for provider, endpoint := range aiProviderURLs {
		if base == endpoint {
			return provider
		}
	}
	return "custom"
}
func defaultAIConfig() aiConfig {
	cfg := aiConfig{APIKey: strings.TrimSpace(os.Getenv("OPENAI_API_KEY")), Model: strings.TrimSpace(os.Getenv("OPENAI_MODEL")), BaseURL: strings.TrimRight(strings.TrimSpace(os.Getenv("OPENROUTER_BASE_URL")), "/"), VPNMode: aiRouteDefault}
	if cfg.BaseURL == "" {
		cfg.BaseURL = aiProviderURLs["openai"]
		if strings.HasPrefix(cfg.APIKey, "sk-or-") {
			cfg.BaseURL = aiProviderURLs["openrouter"]
		}
	}
	if cfg.Model == "" {
		cfg.Model = "gpt-4o-mini"
		if aiProvider(cfg.BaseURL) == "openrouter" {
			cfg.Model = "openai/gpt-4o-mini"
		}
	}
	return cfg
}
func currentAIConfig() aiConfig {
	if cfg := aiConfigSnapshot.Load(); cfg != nil {
		return *cfg
	}
	return defaultAIConfig()
}
func applyAISettingsFromDB() {
	cfg := defaultAIConfig()
	var key, model, base string
	if db.QueryRow(`SELECT IFNULL(api_key,''), IFNULL(model,''), IFNULL(base_url,'') FROM ai_settings WHERE id=1`).Scan(&key, &model, &base) == nil {
		if strings.TrimSpace(key) != "" {
			cfg.APIKey = strings.TrimSpace(key)
		}
		if strings.TrimSpace(model) != "" {
			cfg.Model = strings.TrimSpace(model)
		}
		if strings.TrimSpace(base) != "" {
			cfg.BaseURL = strings.TrimRight(strings.TrimSpace(base), "/")
		}
	}
	if strings.TrimSpace(model) == "" && strings.TrimSpace(os.Getenv("OPENAI_MODEL")) == "" {
		cfg.Model = "gpt-4o-mini"
		if aiProvider(cfg.BaseURL) == "openrouter" {
			cfg.Model = "openai/gpt-4o-mini"
		}
	}
	aiConfigSnapshot.Store(&cfg)
}

// A company can inherit the installation's provider, but its VPN/key settings
// always belong to the owner found in the authenticated user record.
func aiConfigForOwner(ownerID int) (aiConfig, error) {
	inherited := currentAIConfig()
	if inherited.VPNMode == "" {
		inherited.VPNMode = aiRouteDefault
	}
	cfg := aiConfig{OwnerID: ownerID}
	err := db.QueryRow(`SELECT api_key, model, base_url, vpn_mode, vpn_key
		FROM ai_account_settings WHERE owner_account_id = ?`, ownerID).
		Scan(&cfg.APIKey, &cfg.Model, &cfg.BaseURL, &cfg.VPNMode, &cfg.VPNKey)
	if errors.Is(err, sql.ErrNoRows) {
		return inherited, nil
	}
	if err != nil {
		return aiConfig{}, err
	}
	cfg.OwnAPIKey = cfg.APIKey != ""
	if !cfg.OwnAPIKey && cfg.BaseURL == inherited.BaseURL && cfg.VPNMode != aiRouteVPN {
		cfg.APIKey = inherited.APIKey
	}
	return cfg, nil
}

func loadAIConfig(c *gin.Context, settings bool) (aiConfig, bool) {
	u, ok := currentUser(c)
	if !ok || u.OwnerAccountID <= 0 {
		c.JSON(http.StatusForbidden, gin.H{"error": "Недостаточно прав"})
		return aiConfig{}, false
	}
	if settings {
		switch strings.ToLower(strings.TrimSpace(u.Role)) {
		case "owner", "admin", "branch_admin":
		default:
			c.JSON(http.StatusForbidden, gin.H{"error": "Недостаточно прав"})
			return aiConfig{}, false
		}
	}
	cfg, err := aiConfigForOwner(u.OwnerAccountID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить настройки ИИ."})
		return aiConfig{}, false
	}
	cfg.OwnerID = u.OwnerAccountID
	return cfg, true
}
func maskKey(k string) string {
	k = strings.TrimSpace(k)
	if k == "" {
		return ""
	}
	if len(k) <= 8 {
		return "••••"
	}
	return k[:4] + "…" + k[len(k)-4:]
}
func normalizeAIBase(base string) (string, error) {
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(base), "/"))
	if err != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return "", errors.New("Введите API-адрес http:// или https:// без ключа, параметров и фрагмента.")
	}
	if strings.HasSuffix(u.Path, "/chat/completions") || strings.HasSuffix(u.Path, "/models") || strings.HasSuffix(u.Path, "/responses") {
		return "", errors.New("Укажите базовый API-адрес, без /chat/completions, /models или /responses.")
	}
	u.Host = strings.ToLower(u.Host)
	return u.String(), nil
}

type aiSettingsInput struct {
	Provider     string  `json:"provider"`
	BaseURL      *string `json:"baseUrl"`
	Model        *string `json:"model"`
	APIKey       string  `json:"apiKey"`
	VPNMode      *string `json:"vpnMode"`
	VPNKey       string  `json:"vpnKey"`
	RemoveVPNKey bool    `json:"removeVPNKey"`
	Query        string  `json:"query"`
	Page         int     `json:"page"`
}

func bindAISettings(c *gin.Context, input *aiSettingsInput) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
	if err := c.ShouldBindJSON(input); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверные данные подключения ИИ."})
		return false
	}
	return true
}

func resolveAISettings(cur aiConfig, in aiSettingsInput, needModel bool) (aiConfig, error) {
	next := cur
	if in.BaseURL != nil {
		next.BaseURL = strings.TrimSpace(*in.BaseURL)
	}
	if in.Provider != "" && in.Provider != "custom" {
		base, ok := aiProviderURLs[in.Provider]
		if !ok {
			return next, errors.New("Неизвестный провайдер ИИ.")
		}
		if next.BaseURL == "" || in.BaseURL == nil {
			next.BaseURL = base
		}
		if strings.TrimRight(next.BaseURL, "/") != base {
			return next, errors.New("API-адрес не соответствует выбранному провайдеру.")
		}
	}
	var err error
	next.BaseURL, err = normalizeAIBase(next.BaseURL)
	if err != nil {
		return next, err
	}
	if in.Model != nil {
		next.Model = strings.TrimSpace(*in.Model)
	}
	if needModel && (next.Model == "" || len(next.Model) > 250 || strings.ContainsAny(next.Model, "\r\n\t ")) {
		return next, errors.New("Укажите точный ID модели из каталога провайдера.")
	}
	key := strings.TrimSpace(in.APIKey)
	if key != "" {
		next.APIKey = key
		next.OwnAPIKey = true
	} else if next.BaseURL != cur.BaseURL {
		return next, errors.New("Для другого провайдера или API-адреса введите его API-ключ.")
	}
	if next.APIKey == "" {
		return next, errors.New("Введите API-ключ провайдера.")
	}
	if strings.ContainsAny(next.APIKey, "\r\n") || strings.Contains(next.APIKey, "…") || strings.Contains(next.APIKey, "••") {
		return next, errors.New("Введите полный API-ключ, а не его маску.")
	}
	if in.VPNMode != nil {
		next.VPNMode = strings.TrimSpace(*in.VPNMode)
	}
	if next.VPNMode == "" {
		next.VPNMode = aiRouteDefault
	}
	if vpnKey := strings.TrimSpace(in.VPNKey); vpnKey != "" {
		if in.RemoveVPNKey {
			return next, errors.New("Выберите, сохранить новый VPN-ключ или удалить сохранённый.")
		}
		if err := validateAIVPNKey(vpnKey); err != nil {
			return next, err
		}
		next.VPNKey = vpnKey
		if in.VPNMode == nil {
			next.VPNMode = aiRouteVPN
		}
	}
	if in.RemoveVPNKey {
		next.VPNKey = ""
		if next.VPNMode == aiRouteVPN {
			next.VPNMode = aiRouteDirect
		}
	}
	switch next.VPNMode {
	case aiRouteDefault, aiRouteDirect:
	case aiRouteVPN:
		if next.VPNKey == "" {
			return next, errors.New("Вставьте полную ссылку VPN или прокси.")
		}
		if !strings.HasPrefix(next.BaseURL, "https://") {
			return next, errors.New("Для соединения через VPN укажите API-адрес провайдера с HTTPS.")
		}
		if !next.OwnAPIKey {
			return next, errors.New("Для своего VPN введите API-ключ провайдера этой компании.")
		}
	default:
		return next, errors.New("Выберите способ подключения ИИ.")
	}
	return next, nil
}
func getAISettings(c *gin.Context) {
	cfg, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	maskedKey := ""
	if cfg.OwnAPIKey {
		maskedKey = maskKey(cfg.APIKey)
	}
	c.JSON(http.StatusOK, gin.H{
		"provider": aiProvider(cfg.BaseURL), "model": cfg.Model, "baseUrl": cfg.BaseURL,
		"hasKey": cfg.APIKey != "", "keyMasked": maskedKey, "hasOwnAPIKey": cfg.OwnAPIKey,
		"vpnMode": cfg.VPNMode, "hasVPNKey": cfg.VPNKey != "", "serverVPN": aiDirectTransport.Proxy != nil,
		"scope": "account",
	})
}
func setAISettings(c *gin.Context) {
	var input aiSettingsInput
	if !bindAISettings(c, &input) {
		return
	}
	aiConfigSaveMu.Lock()
	defer aiConfigSaveMu.Unlock()
	current, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	cfg, err := resolveAISettings(current, input, true)
	if err != nil {
		c.JSON(400, gin.H{"error": err.Error()})
		return
	}
	apiKey := ""
	if cfg.OwnAPIKey {
		apiKey = cfg.APIKey
	}
	if _, err = db.Exec(`INSERT INTO ai_account_settings(owner_account_id,api_key,model,base_url,vpn_mode,vpn_key,updated_at)
		VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_account_id) DO UPDATE SET api_key=excluded.api_key,
		model=excluded.model,base_url=excluded.base_url,vpn_mode=excluded.vpn_mode,vpn_key=excluded.vpn_key,
		updated_at=excluded.updated_at`, cfg.OwnerID, apiKey, cfg.Model, cfg.BaseURL, cfg.VPNMode, cfg.VPNKey, time.Now().Format(time.RFC3339)); err != nil {
		c.JSON(500, gin.H{"error": "Не удалось сохранить подключение ИИ."})
		return
	}
	c.JSON(200, gin.H{"ok": true})
}

func doAIRequest(req *http.Request, cfg aiConfig, timeout time.Duration) (*http.Response, error) {
	return doAIRequestWithClient(req, cfg, directHTTPClient(timeout))
}

func doAIRequestWithClient(req *http.Request, cfg aiConfig, base *http.Client) (*http.Response, error) {
	client := *base
	switch cfg.VPNMode {
	case "", aiRouteDefault:
	case aiRouteDirect:
		client.Transport = aiNoProxyTransport
	case aiRouteVPN:
		if req.URL.Scheme != "https" || !cfg.OwnAPIKey {
			return nil, errors.New("Для VPN нужны HTTPS-адрес и API-ключ провайдера этой компании.")
		}
		tr, err := buildAIVPNTransport(cfg.VPNKey, cfg.OwnerID)
		if err != nil {
			return nil, errors.New("Не удалось применить VPN. Проверьте сохранённую ссылку в настройках ИИ.")
		}
		client.Transport = tr
	default:
		return nil, errors.New("Проверьте способ подключения в настройках ИИ.")
	}
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err == nil {
		return resp, nil
	}
	if cfg.VPNMode == aiRouteVPN {
		var vpnErr *aiVPNError
		if errors.As(err, &vpnErr) {
			return nil, vpnErr
		}
		return nil, errors.New("Не удалось связаться с провайдером через VPN. Проверьте подключение в настройках ИИ.")
	}
	return nil, errors.New("Не удалось связаться с провайдером. Проверьте адрес и доступ с сервера.")
}

func aiProviderErrorText(cfg aiConfig, status int, body []byte) string {
	text := friendlyAIError(status, body)
	for _, value := range []string{cfg.APIKey, cfg.VPNKey} {
		if value != "" {
			text = strings.ReplaceAll(text, value, "[скрыто]")
		}
	}
	runes := []rune(text)
	return strings.TrimSpace(string(runes[:min(len(runes), 480)]))
}

func aiSettingsRequest(ctx context.Context, cfg aiConfig, method, path string, body any) ([]byte, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, cfg.BaseURL+path, reader)
	if err != nil {
		return nil, errors.New("Некорректный API-адрес.")
	}
	req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := doAIRequestWithClient(req, cfg, aiSettingsClient)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 12<<20))
	if err != nil {
		return nil, errors.New("Не удалось прочитать ответ провайдера.")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New(aiProviderErrorText(cfg, resp.StatusCode, data))
	}
	return data, nil
}
func testAISettings(c *gin.Context) {
	current, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	var input aiSettingsInput
	if !bindAISettings(c, &input) {
		return
	}
	cfg, err := resolveAISettings(current, input, true)
	if err != nil {
		c.JSON(400, gin.H{"error": err.Error()})
		return
	}
	// Draft values are tested without changing the active connection.
	body := map[string]any{"model": cfg.Model, "messages": []map[string]string{{"role": "user", "content": "Reply OK."}}, "max_tokens": 16}
	data, err := aiSettingsRequest(c.Request.Context(), cfg, http.MethodPost, "/chat/completions", body)
	if err == nil {
		var response struct {
			Choices []json.RawMessage `json:"choices"`
		}
		if json.Unmarshal(data, &response) != nil || len(response.Choices) == 0 {
			err = errors.New("Провайдер не вернул ответ модели в формате Chat Completions.")
		}
	}
	if err != nil {
		c.JSON(200, gin.H{"ok": false, "error": err.Error()})
		return
	}
	c.JSON(200, gin.H{"ok": true, "model": cfg.Model, "provider": aiProvider(cfg.BaseURL)})
}

type aiCatalogModel struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ContextLength int    `json:"contextLength"`
	Vision        bool   `json:"vision"`
}

func parseAIModelCatalog(data []byte) ([]aiCatalogModel, int, error) {
	var raw struct {
		Data []struct {
			ID            string   `json:"id"`
			Name          string   `json:"name"`
			Category      string   `json:"category"`
			ContextLength int      `json:"context_length"`
			Input         []string `json:"input_modalities"`
			Architecture  struct {
				Input  []string `json:"input_modalities"`
				Output []string `json:"output_modalities"`
			} `json:"architecture"`
		} `json:"data"`
		Total int `json:"total"`
	}
	if json.Unmarshal(data, &raw) != nil || raw.Data == nil {
		return nil, 0, errors.New("Провайдер вернул непонятный список моделей. Можно указать ID вручную.")
	}
	out := make([]aiCatalogModel, 0, len(raw.Data))
	seen := map[string]bool{}
	for _, m := range raw.Data {
		if m.ID == "" || seen[m.ID] || m.Category != "" && m.Category != "llm" {
			continue
		}
		if len(m.Architecture.Output) > 0 {
			text := false
			for _, v := range m.Architecture.Output {
				if v == "text" {
					text = true
				}
			}
			if !text {
				continue
			}
		}
		vision := false
		for _, v := range append(m.Input, m.Architecture.Input...) {
			if v == "image" {
				vision = true
			}
		}
		name := m.Name
		if name == "" {
			name = m.ID
		}
		seen[m.ID] = true
		out = append(out, aiCatalogModel{m.ID, name, m.ContextLength, vision})
	}
	sort.Slice(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out, raw.Total, nil
}
func getAIModels(c *gin.Context) {
	current, ok := loadAIConfig(c, true)
	if !ok {
		return
	}
	var input aiSettingsInput
	if !bindAISettings(c, &input) {
		return
	}
	cfg, err := resolveAISettings(current, input, false)
	if err != nil {
		c.JSON(400, gin.H{"error": err.Error()})
		return
	}
	page := input.Page
	if page < 1 {
		page = 1
	}
	path := "/models"
	if aiProvider(cfg.BaseURL) == "odirouter" {
		q := url.Values{"category": {"llm"}, "output_modality": {"text"}, "page": {strconv.Itoa(page)}, "page_size": {"100"}, "keyword": {strings.TrimSpace(input.Query)}}
		path = "/models/catalog?" + q.Encode()
	}
	data, err := aiSettingsRequest(c.Request.Context(), cfg, http.MethodGet, path, nil)
	if err != nil {
		c.JSON(502, gin.H{"error": err.Error()})
		return
	}
	models, total, err := parseAIModelCatalog(data)
	if err != nil {
		c.JSON(502, gin.H{"error": err.Error()})
		return
	}
	if aiProvider(cfg.BaseURL) != "odirouter" {
		query := strings.ToLower(strings.TrimSpace(input.Query))
		filtered := make([]aiCatalogModel, 0)
		for _, m := range models {
			if strings.Contains(strings.ToLower(m.Name+" "+m.ID), query) {
				filtered = append(filtered, m)
			}
		}
		models = filtered
		total = len(models)
	}
	c.JSON(200, gin.H{"models": models, "total": total, "page": page, "hasMore": aiProvider(cfg.BaseURL) == "odirouter" && page*100 < total})
}

// friendlyAIError — короткое человекочитаемое сообщение из ответа провайдера.
func friendlyAIError(status int, data []byte) string {
	var apiResp openAIResponse
	_ = json.Unmarshal(data, &apiResp)
	if apiResp.Error != nil && strings.TrimSpace(apiResp.Error.Message) != "" {
		return apiResp.Error.Message
	}
	if m := aiNetworkBlockMessage(status, data); m != "" {
		return m
	}
	return "Провайдер вернул ошибку: " + http.StatusText(status) + ". Проверьте ключ, модель и баланс в кабинете провайдера."
}
