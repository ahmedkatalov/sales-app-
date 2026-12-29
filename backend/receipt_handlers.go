package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
)

const (
	receiptRequestBudget = 4 * time.Second
	receiptClaimTTL      = 30 * time.Second
	receiptPrintMode     = "print"
	receiptWebhookMode   = "webhook"
)

var (
	errReceiptEndpoint        = errors.New("Укажите публичный HTTPS-адрес кассового шлюза без логина, пароля, параметров и фрагмента.")
	errReceiptSettingsChanged = errors.New("Настройки печати обновились. Откройте чек заново.")
	errReceiptUnavailable     = "Чек недоступен для этой продажи."
	receiptPlatformAddress    = netip.MustParseAddr("168.63.129.16")
)

type receiptStyle struct {
	ShopFont  string `json:"shopFont"`
	ShopSize  string `json:"shopSize"`
	ShowBrand bool   `json:"showBrand"`
}

// Only these public fields go to the printer for a test job.
type receiptAppearance struct {
	ShopName string `json:"shopName"`
	receiptStyle
}

type receiptSettings struct {
	receiptAppearance
	shopNameAuto bool
	Enabled      bool
	Mode         string
	Endpoint     string
	token        string
}

type receiptSettingsView struct {
	receiptAppearance
	ShopNameAuto bool   `json:"shopNameAuto"`
	Enabled      bool   `json:"enabled"`
	Mode         string `json:"mode"`
	Endpoint     string `json:"endpoint"`
	HasToken     bool   `json:"hasToken"`
}

func (s receiptSettings) view() receiptSettingsView {
	return receiptSettingsView{
		receiptAppearance: s.receiptAppearance, ShopNameAuto: s.shopNameAuto,
		Enabled: s.Enabled, Mode: s.Mode,
		Endpoint: s.Endpoint, HasToken: s.token != "",
	}
}

type receiptSettingsInput struct {
	Enabled     *bool   `json:"enabled"`
	Mode        *string `json:"mode"`
	ShopName    *string `json:"shopName"`
	ShopFont    *string `json:"shopFont"`
	ShopSize    *string `json:"shopSize"`
	ShowBrand   *bool   `json:"showBrand"`
	Endpoint    *string `json:"endpoint"`
	Token       string  `json:"token"`
	RemoveToken bool    `json:"removeToken"`
}

type receiptSettingsReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readReceiptSettings(ctx context.Context, reader receiptSettingsReader, accountID int) (receiptSettings, error) {
	cfg := receiptSettings{Mode: receiptPrintMode}
	cfg.receiptStyle = receiptStyle{ShopFont: "sans", ShopSize: "medium", ShowBrand: true}
	err := reader.QueryRowContext(ctx, `
		SELECT enabled, mode, shop_name, shop_font, shop_size, show_brand, endpoint, token
		FROM receipt_settings WHERE account_id = ?
	`, accountID).Scan(&cfg.Enabled, &cfg.Mode, &cfg.ShopName, &cfg.ShopFont, &cfg.ShopSize, &cfg.ShowBrand, &cfg.Endpoint, &cfg.token)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return receiptSettings{}, err
	}
	if strings.TrimSpace(cfg.ShopName) == "" {
		cfg.shopNameAuto = true
		// Legacy accounts may still use the owner ID for the main point.
		err = reader.QueryRowContext(ctx, `
			SELECT COALESCE(
				(SELECT NULLIF(TRIM(name), '') FROM workspaces WHERE account_id * 100000 + id = ?),
				(SELECT NULLIF(TRIM(name), '') FROM workspaces WHERE account_id = ? AND is_main = 1 ORDER BY id LIMIT 1),
				(SELECT NULLIF(TRIM(name), '') FROM accounts WHERE id = ?),
				'Торговая точка')
		`, accountID, accountID, accountID).Scan(&cfg.ShopName)
		if err != nil {
			return receiptSettings{}, err
		}
	}
	return cfg, nil
}

func normalizeReceiptEndpoint(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) > 2048 || strings.Contains(raw, "#") || strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return "", errReceiptEndpoint
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Opaque != "" || u.RawQuery != "" ||
		u.ForceQuery || !validAIVPNHost(u.Hostname()) || strings.IndexFunc(u.Path, unicode.IsControl) >= 0 {
		return "", errReceiptEndpoint
	}

	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	ip, addrErr := netip.ParseAddr(host)
	if addrErr == nil && !isPublicReceiptIP(ip) {
		return "", errReceiptEndpoint
	}
	port := u.Port()
	if port != "" {
		p, err := strconv.ParseUint(port, 10, 16)
		if err != nil || p == 0 {
			return "", errReceiptEndpoint
		}
		port = strconv.FormatUint(p, 10)
	}
	switch {
	case port != "" && port != "443":
		u.Host = net.JoinHostPort(host, port)
	case addrErr == nil && ip.Is6():
		u.Host = "[" + host + "]"
	default:
		u.Host = host
	}
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String(), nil
}

func isPublicReceiptIP(ip netip.Addr) bool {
	// This cloud platform address is locally routed even though it is outside private ranges.
	return ip.Unmap() != receiptPlatformAddress && isPublicAIVPNIP(ip)
}

func resolveReceiptSettings(cfg receiptSettings, input receiptSettingsInput) (receiptSettings, error) {
	if input.Enabled != nil {
		cfg.Enabled = *input.Enabled
	}
	if input.Mode != nil {
		cfg.Mode = strings.TrimSpace(*input.Mode)
	}
	if cfg.Mode != receiptPrintMode && cfg.Mode != receiptWebhookMode {
		return cfg, errors.New("Выберите печать или HTTPS-шлюз.")
	}
	if input.ShopName != nil {
		cfg.ShopName = strings.TrimSpace(*input.ShopName)
		cfg.shopNameAuto = cfg.ShopName == ""
		if utf8.RuneCountInString(cfg.ShopName) > 100 || strings.IndexFunc(cfg.ShopName, unicode.IsControl) >= 0 {
			return cfg, errors.New("Название точки должно содержать до 100 символов в одной строке.")
		}
	}
	if input.ShopFont != nil {
		switch *input.ShopFont {
		case "sans", "serif", "italic", "mono":
			cfg.ShopFont = *input.ShopFont
		default:
			return cfg, errors.New("Выберите шрифт названия на чеке.")
		}
	}
	if input.ShopSize != nil {
		switch *input.ShopSize {
		case "small", "medium", "large":
			cfg.ShopSize = *input.ShopSize
		default:
			return cfg, errors.New("Выберите размер названия на чеке.")
		}
	}
	if input.ShowBrand != nil {
		cfg.ShowBrand = *input.ShowBrand
	}
	if input.Endpoint != nil {
		endpoint := strings.TrimSpace(*input.Endpoint)
		if endpoint != "" {
			var err error
			endpoint, err = normalizeReceiptEndpoint(endpoint)
			if err != nil {
				return cfg, err
			}
		}
		if endpoint != cfg.Endpoint {
			cfg.token = ""
		}
		cfg.Endpoint = endpoint
	}
	switch token := strings.TrimSpace(input.Token); {
	case token != "":
		if cfg.Endpoint == "" || input.RemoveToken || len(token) > 2048 ||
			strings.IndexFunc(token, func(r rune) bool { return r < '!' || r > '~' }) >= 0 {
			return cfg, errors.New("Введите полный токен шлюза без пробелов и переносов строки.")
		}
		cfg.token = token
	case input.RemoveToken:
		cfg.token = ""
	}
	if cfg.Enabled && cfg.Mode == receiptWebhookMode && cfg.Endpoint == "" {
		return cfg, errors.New("Укажите HTTPS-адрес кассового шлюза.")
	}
	return cfg, nil
}

func receiptSettingsError(c *gin.Context) {
	c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось получить или сохранить настройки чеков."})
}

func getReceiptSettings(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	cfg, err := readReceiptSettings(c.Request.Context(), db, accountID(c))
	if err != nil {
		receiptSettingsError(c)
		return
	}
	c.JSON(http.StatusOK, cfg.view())
}

func getReceiptStatus(c *gin.Context) {
	cfg, err := readReceiptSettings(c.Request.Context(), db, accountID(c))
	if err != nil {
		receiptSettingsError(c)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, struct {
		Enabled bool `json:"enabled"`
		receiptAppearance
	}{cfg.Enabled, cfg.receiptAppearance})
}

func bindReceiptSettings(c *gin.Context, allowEmpty bool) (receiptSettingsInput, bool) {
	var input receiptSettingsInput
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16*1024)
	err := c.ShouldBindJSON(&input)
	if err != nil && !(allowEmpty && errors.Is(err, io.EOF)) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверные данные настроек чеков."})
		return input, false
	}
	return input, true
}

func setReceiptSettings(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	input, ok := bindReceiptSettings(c, false)
	if !ok {
		return
	}
	ctx, accID := c.Request.Context(), accountID(c)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		receiptSettingsError(c)
		return
	}
	defer tx.Rollback()

	cfg, err := readReceiptSettings(ctx, tx, accID)
	if err != nil {
		receiptSettingsError(c)
		return
	}
	cfg, err = resolveReceiptSettings(cfg, input)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	// Never freeze an automatic workspace name on an unrelated settings change.
	storedName := cfg.ShopName
	if cfg.shopNameAuto {
		storedName = ""
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO receipt_settings (account_id, enabled, mode, shop_name, shop_font, shop_size, show_brand, endpoint, token)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (account_id) DO UPDATE SET enabled = excluded.enabled, mode = excluded.mode,
			shop_name = excluded.shop_name, shop_font = excluded.shop_font, shop_size = excluded.shop_size,
			show_brand = excluded.show_brand, endpoint = excluded.endpoint, token = excluded.token
	`, accID, cfg.Enabled, cfg.Mode, storedName, cfg.ShopFont, cfg.ShopSize, cfg.ShowBrand, cfg.Endpoint, cfg.token)
	if err == nil && cfg.ShopName == "" {
		// The manager cleared the override. Return the resolved name immediately.
		cfg, err = readReceiptSettings(ctx, tx, accID)
	}
	if err == nil && !cfg.Enabled {
		err = releaseReceiptStation(ctx, tx, accID)
	}
	if err != nil || tx.Commit() != nil {
		receiptSettingsError(c)
		return
	}
	c.JSON(http.StatusOK, cfg.view())
}

func testReceiptSettings(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	input, ok := bindReceiptSettings(c, true)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), receiptRequestBudget)
	defer cancel()
	cfg, err := readReceiptSettings(ctx, db, accountID(c))
	if err != nil {
		receiptSettingsError(c)
		return
	}
	cfg, err = resolveReceiptSettings(cfg, input)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if cfg.Mode != receiptWebhookMode || cfg.Endpoint == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Для проверки выберите HTTPS-шлюз и укажите его адрес."})
		return
	}
	id, err := newReceiptAttemptID()
	if err != nil {
		receiptSettingsError(c)
		return
	}
	if !deliverReceiptBridge(ctx, cfg, "okvion-receipt-test-"+id, receiptBridgePayload{Event: "receipt.test"}).sent {
		c.JSON(http.StatusBadGateway, gin.H{"ok": false, "error": "Кассовый шлюз не подтвердил проверку. Проверьте адрес и токен."})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

type purchaseReceiptItem struct {
	Name  string  `json:"name"`
	Qty   float64 `json:"qty"`
	Price float64 `json:"price"`
	Total float64 `json:"total"`
}

type purchaseReceiptData struct {
	SaleID         int                   `json:"saleId"`
	ShopName       string                `json:"shopName"`
	CreatedAt      string                `json:"createdAt"`
	PaymentType    string                `json:"paymentType"`
	Subtotal       float64               `json:"subtotal"`
	DiscountAmount float64               `json:"discountAmount"`
	Total          float64               `json:"total"`
	Items          []purchaseReceiptItem `json:"items"`
}

type purchaseReceipt struct {
	purchaseReceiptData
	// Shown on the register and its printouts, excluded from receiptBridgePayload.
	receiptStyle
	PointID      int     `json:"pointId"`
	EmployeeName string  `json:"employeeName,omitempty"`
	ManualOnly   bool    `json:"manualOnly,omitempty"`
	CashGiven    float64 `json:"cashGiven"`
	Delivery     string  `json:"delivery"`
	hasAttempt   bool
}

type receiptBridgePayload struct {
	Event   string               `json:"event"`
	Receipt *purchaseReceiptData `json:"receipt,omitempty"`
}

type receiptDeliveryState struct {
	status, endpoint, shopName string
	locked                     bool
	updatedAt                  int64
}

func readReceiptDelivery(ctx context.Context, reader receiptSettingsReader, accountID, saleID int) (receiptDeliveryState, error) {
	var state receiptDeliveryState
	err := reader.QueryRowContext(ctx, `
		SELECT status, endpoint, shop_name, destination_locked, updated_at
		FROM receipt_deliveries WHERE account_id = ? AND sale_id = ?
	`, accountID, saleID).Scan(&state.status, &state.endpoint, &state.shopName, &state.locked, &state.updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return state, err
}

func (state receiptDeliveryState) result(endpoint string) string {
	switch {
	case state.status != "sent" && state.endpoint != endpoint && (state.locked || state.status == "sending"):
		return "blocked"
	case state.status == "sending" && time.Unix(state.updatedAt, 0).Add(receiptClaimTTL).Before(time.Now()):
		return "failed"
	case state.status == "failed" || state.status == "sent":
		return state.status
	default:
		return "pending"
	}
}

type receiptSource interface {
	receiptSettingsReader
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func loadPurchaseReceipt(ctx context.Context, reader receiptSource, accountID, saleID int) (receiptSettings, *purchaseReceipt, error) {
	cfg, err := readReceiptSettings(ctx, reader, accountID)
	if err != nil {
		return cfg, nil, err
	}
	if !cfg.Enabled {
		return cfg, nil, sql.ErrNoRows
	}
	rows, err := reader.QueryContext(ctx, `
		SELECT s.id, COALESCE(s.created_at, ''), s.payment_type, COALESCE(s.subtotal, 0),
			COALESCE(s.discount_amount, 0), COALESCE(s.total, 0), COALESCE(s.cash_given, 0),
			COALESCE(NULLIF(s.employee_name, ''), e.name, ''),
			i.id, COALESCE(i.name, ''), COALESCE(i.qty, 0), COALESCE(i.price, 0), COALESCE(i.total, 0)
		FROM active_sales AS s
		LEFT JOIN employees e ON e.id = s.employee_id AND e.account_id = s.account_id
		LEFT JOIN sale_items AS i ON i.sale_id = s.id
		WHERE s.account_id = ? AND s.id = ? AND s.payment_type IN ('cash', 'transfer')
		ORDER BY i.id
	`, accountID, saleID)
	if err != nil {
		return cfg, nil, err
	}
	defer rows.Close()
	r := &purchaseReceipt{PointID: accountID, receiptStyle: cfg.receiptStyle}
	r.Items = make([]purchaseReceiptItem, 0)
	for rows.Next() {
		var itemID sql.NullInt64
		var item purchaseReceiptItem
		if err := rows.Scan(&r.SaleID, &r.CreatedAt, &r.PaymentType, &r.Subtotal, &r.DiscountAmount, &r.Total,
			&r.CashGiven, &r.EmployeeName, &itemID, &item.Name, &item.Qty, &item.Price, &item.Total); err != nil {
			return cfg, nil, err
		}
		if itemID.Valid {
			r.Items = append(r.Items, item)
		}
	}
	if err := rows.Err(); err != nil {
		return cfg, nil, err
	}
	if err := rows.Close(); err != nil {
		return cfg, nil, err
	}
	if r.SaleID == 0 {
		return cfg, nil, sql.ErrNoRows
	}
	state, err := readReceiptDelivery(ctx, reader, accountID, saleID)
	if err != nil {
		return cfg, nil, err
	}
	r.ShopName = cfg.ShopName
	if state.shopName != "" {
		r.ShopName = state.shopName
	}
	r.hasAttempt = state.status != ""
	r.Delivery = "print"
	if cfg.Mode == receiptWebhookMode {
		r.Delivery = state.result(cfg.Endpoint)
	}
	return cfg, r, nil
}

func newReceiptAttemptID() (string, error) {
	var buf [16]byte
	_, err := rand.Read(buf[:])
	return hex.EncodeToString(buf[:]), err
}

func receiptIdempotencyKey(accountID, saleID int) string {
	digest := sha256.Sum256([]byte(fmt.Sprintf("okvion-receipt-v1:%d:%d", accountID, saleID)))
	return "okvion-receipt-" + hex.EncodeToString(digest[:])
}

func dispatchPurchaseReceipt(ctx context.Context, accountID int, cfg receiptSettings, r *purchaseReceipt, retry bool) error {
	if cfg.Mode != receiptWebhookMode || r.Delivery == "sent" || r.Delivery == "blocked" {
		return nil
	}
	id, err := newReceiptAttemptID()
	if err != nil {
		return err
	}
	now := time.Now()
	// A claim survives a process exit. Only an explicit retry can recover a stale claim.
	result, err := db.ExecContext(ctx, `
		INSERT INTO receipt_deliveries (account_id, sale_id, status, attempt_id, endpoint, shop_name, updated_at)
		SELECT ?, ?, 'sending', ?, ?, ?, ?
		WHERE EXISTS (SELECT 1 FROM receipt_settings WHERE account_id = ? AND enabled = 1
			AND mode = 'webhook' AND endpoint = ? AND token = ?)
		  AND EXISTS (SELECT 1 FROM active_sales WHERE account_id = ? AND id = ? AND payment_type IN ('cash', 'transfer'))
		  AND (NOT ? OR EXISTS (SELECT 1 FROM receipt_deliveries WHERE account_id = ? AND sale_id = ?))
		ON CONFLICT (account_id, sale_id) DO UPDATE SET status = 'sending', attempt_id = excluded.attempt_id,
			endpoint = excluded.endpoint, updated_at = excluded.updated_at,
			destination_locked = CASE WHEN receipt_deliveries.status = 'sending' THEN 1 ELSE receipt_deliveries.destination_locked END
		WHERE ? AND (
			(receipt_deliveries.status = 'failed'
				AND (receipt_deliveries.destination_locked = 0 OR receipt_deliveries.endpoint = excluded.endpoint))
			OR (receipt_deliveries.status = 'sending' AND receipt_deliveries.updated_at <= ?
				AND receipt_deliveries.endpoint = excluded.endpoint))
	`, accountID, r.SaleID, id, cfg.Endpoint, r.ShopName, now.Unix(),
		accountID, cfg.Endpoint, cfg.token, accountID, r.SaleID,
		retry, accountID, r.SaleID, retry, now.Add(-receiptClaimTTL).Unix())
	if err != nil {
		return err
	}
	claimed, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if claimed == 0 {
		state, err := readReceiptDelivery(ctx, db, accountID, r.SaleID)
		if err != nil {
			return err
		}
		r.Delivery = state.result(cfg.Endpoint)
		if state.shopName != "" {
			r.ShopName = state.shopName
		}
		if retry && state.status == "" {
			return errReceiptSettingsChanged
		}
		return nil
	}

	outcome := deliverReceiptBridge(ctx, cfg, receiptIdempotencyKey(accountID, r.SaleID),
		receiptBridgePayload{Event: "receipt.paid", Receipt: &r.purchaseReceiptData})
	r.Delivery = "failed"
	if outcome.sent {
		r.Delivery = "sent"
	}
	// The caller may have disconnected after payment or during delivery.
	// Finish the durable receipt state using a short independent deadline.
	finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 500*time.Millisecond)
	defer cancel()
	final, err := db.ExecContext(finish, `
		UPDATE receipt_deliveries
		SET status = ?, updated_at = ?, destination_locked = CASE WHEN ? THEN 1 ELSE destination_locked END
		WHERE account_id = ? AND sale_id = ? AND status = 'sending' AND attempt_id = ?
	`, r.Delivery, time.Now().Unix(), outcome.mayHaveSent || outcome.sent, accountID, r.SaleID, id)
	if err != nil {
		return err
	}
	if updated, err := final.RowsAffected(); err != nil || updated != 1 {
		return errReceiptSettingsChanged
	}
	return nil
}

// receiptForPaidSale is called after the sale transaction commits.
// Idempotent sale replays read the receipt without starting delivery again.
func receiptForPaidSale(c *gin.Context, saleID int, automatic bool) *purchaseReceipt {
	ctx, cancel := context.WithTimeout(c.Request.Context(), receiptRequestBudget)
	defer cancel()
	accID := accountID(c)
	cfg, r, err := loadPurchaseReceipt(ctx, db, accID, saleID)
	if err != nil {
		return nil
	}
	// A checkout retry can return a previously paid sale. The first client
	// may already have handed it to a local printer.
	r.ManualOnly = !automatic
	if !automatic && !r.hasAttempt {
		r.Delivery = "print"
	} else if automatic && r.Delivery == "pending" && cfg.Mode == receiptWebhookMode {
		if err := dispatchPurchaseReceipt(ctx, accID, cfg, r, false); err != nil {
			r.Delivery = "failed"
		}
	}
	return r
}

func getSaleReceipt(c *gin.Context) {
	r := receiptForPaidSale(c, parsePositiveInt(c.Param("id")), false)
	if r == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": errReceiptUnavailable})
		return
	}
	c.JSON(http.StatusOK, r)
}

func sendSaleReceipt(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), receiptRequestBudget)
	defer cancel()
	accID := accountID(c)
	cfg, r, err := loadPurchaseReceipt(ctx, db, accID, parsePositiveInt(c.Param("id")))
	if errors.Is(err, sql.ErrNoRows) {
		c.JSON(http.StatusNotFound, gin.H{"error": errReceiptUnavailable})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить чек."})
		return
	}
	if cfg.Mode != receiptWebhookMode {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Для отправки чека подключите HTTPS-шлюз."})
		return
	}
	if !r.hasAttempt {
		r.Delivery = "print"
		c.JSON(http.StatusOK, r)
		return
	}
	if err := dispatchPurchaseReceipt(ctx, accID, cfg, r, true); err != nil {
		if errors.Is(err, errReceiptSettingsChanged) {
			c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
		} else {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить статус доставки чека."})
		}
		return
	}
	c.JSON(http.StatusOK, r)
}

type receiptBridgeOutcome struct {
	sent, mayHaveSent bool
}

var deliverReceiptBridge = postReceiptBridge

func postReceiptBridge(ctx context.Context, cfg receiptSettings, key string, payload receiptBridgePayload) receiptBridgeOutcome {
	raw, err := normalizeReceiptEndpoint(cfg.Endpoint)
	if err != nil {
		return receiptBridgeOutcome{}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return receiptBridgeOutcome{}
	}
	ip, err := resolveAIVPNIP(ctx, u.Hostname())
	if err != nil {
		return receiptBridgeOutcome{}
	}
	addr, err := netip.ParseAddr(ip)
	if err != nil || !isPublicReceiptIP(addr) {
		return receiptBridgeOutcome{}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return receiptBridgeOutcome{}
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	dialer := net.Dialer{Timeout: receiptRequestBudget}
	transport := &http.Transport{
		// The original host stays in the request and TLS certificate checks,
		// and the socket uses only the validated DNS result.
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if addr != net.JoinHostPort(u.Hostname(), port) {
				return nil, errReceiptEndpoint
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip, port))
		},
		DisableKeepAlives:      true,
		TLSHandshakeTimeout:    receiptRequestBudget,
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
		MaxResponseHeaderBytes: 64 * 1024,
	}
	defer transport.CloseIdleConnections()
	var connected atomic.Bool
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn:      func(httptrace.GotConnInfo) { connected.Store(true) },
		WroteHeaders: func() { connected.Store(true) },
	}), http.MethodPost, raw, bytes.NewReader(body))
	if err != nil {
		return receiptBridgeOutcome{}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Idempotency-Key", key)
	if cfg.token != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.token)
	}
	// RoundTrip performs no redirects and the caller sees a simple delivery outcome.
	resp, err := transport.RoundTrip(req)
	if err != nil {
		return receiptBridgeOutcome{mayHaveSent: connected.Load()}
	}
	defer resp.Body.Close()
	return receiptBridgeOutcome{sent: resp.StatusCode >= 200 && resp.StatusCode < 300, mayHaveSent: true}
}
