package main

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
)

type aiBalance struct {
	Provider  string    `json:"provider"`
	Amount    float64   `json:"amount"`
	Currency  string    `json:"currency"`
	Budget    *float64  `json:"budget,omitempty"`
	Low       bool      `json:"low"`
	CheckedAt time.Time `json:"checkedAt"`
}

func getAIBalance(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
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
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if !cfg.OwnAPIKey {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Для проверки баланса введите API-ключ своей компании. Баланс общего ключа сервера недоступен."})
		return
	}

	// Only send the key to a known endpoint, never to an arbitrary compatible API.
	provider := aiProvider(cfg.BaseURL)
	var path string
	switch provider {
	case "aitunnel":
		path = "/aitunnel/balance"
	case "openrouter":
		path = "/credits"
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "Для этого провайдера проверьте баланс в личном кабинете."})
		return
	}

	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodGet, cfg.BaseURL+path, nil)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Некорректный API-адрес."})
		return
	}
	req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
	req.Header.Set("Accept", "application/json")
	resp, err := doAIRequestWithClient(req, cfg, aiSettingsClient)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "Не удалось запросить баланс. Проверьте подключение к провайдеру и настройки VPN."})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		// Provider errors can contain credentials. Never forward their bodies or
		// propagate a provider's 401 as a failure of the user's Okvion session.
		c.JSON(http.StatusBadGateway, gin.H{"error": aiBalanceStatusMessage(provider, resp.StatusCode)})
		return
	}
	const maxSize = 64 << 10
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
	if err != nil || len(body) > maxSize {
		c.JSON(http.StatusBadGateway, gin.H{"error": "Не удалось прочитать ответ о балансе."})
		return
	}
	balance, err := parseAIBalance(provider, body)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "Провайдер вернул некорректные данные о балансе."})
		return
	}
	balance.CheckedAt = time.Now().UTC()
	c.JSON(http.StatusOK, balance)
}

func aiBalanceStatusMessage(provider string, status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "Провайдер отклонил API-ключ. Проверьте ключ и выбранного провайдера."
	case http.StatusForbidden:
		if provider == "openrouter" {
			return "У ключа нет доступа к балансу OpenRouter. Обратитесь к администратору организации."
		}
		return "Ключу недоступен баланс AITUNNEL. Проверьте права ключа в личном кабинете."
	case http.StatusTooManyRequests:
		return "Слишком много запросов баланса. Повторите проверку позже."
	default:
		return "Провайдер не вернул баланс. Повторите проверку позже."
	}
}

func parseAIBalance(provider string, body []byte) (aiBalance, error) {
	result := aiBalance{Provider: provider}
	// json.Number accepts decimal strings as well as numbers, but missing or
	// null required fields fail Float64 instead of producing a false zero.
	switch provider {
	case "aitunnel":
		var raw struct {
			Balance json.Number  `json:"balance"`
			Budget  *json.Number `json:"budget"`
		}
		if err := json.Unmarshal(body, &raw); err != nil {
			return aiBalance{}, err
		}
		amount, err := raw.Balance.Float64()
		if err != nil {
			return aiBalance{}, err
		}
		result.Currency, result.Amount = "RUB", amount
		if raw.Budget != nil {
			budget, err := raw.Budget.Float64()
			if err != nil {
				return aiBalance{}, err
			}
			result.Budget = &budget
		}
	case "openrouter":
		// Only purchased credits are unrestricted. Grants can be model-specific.
		var raw struct {
			Data struct {
				Credits json.Number `json:"total_credits"`
				Usage   json.Number `json:"total_usage"`
			} `json:"data"`
		}
		if err := json.Unmarshal(body, &raw); err != nil {
			return aiBalance{}, err
		}
		credits, err := raw.Data.Credits.Float64()
		if err != nil {
			return aiBalance{}, err
		}
		usage, err := raw.Data.Usage.Float64()
		if err != nil {
			return aiBalance{}, err
		}
		// Match the usage report's precision so decimal subtraction does not
		// trigger a spurious low-balance warning at exactly one dollar.
		result.Currency, result.Amount = "USD", math.Round((credits-usage)*1e9)/1e9
		if math.IsInf(result.Amount, 0) {
			return aiBalance{}, errors.New("invalid credit balance")
		}
	default:
		return aiBalance{}, errors.New("unsupported balance provider")
	}
	result.Low = result.Amount < 1 || (result.Budget != nil && *result.Budget < 1)
	return result, nil
}
