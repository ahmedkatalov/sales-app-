package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	receiptTestA = 4100009
	receiptTestB = 4100010
)

func setupReceiptTest(t *testing.T) *gin.Engine {
	t.Helper()
	orig, origDelivery := db, deliverReceiptBridge
	tdb, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	tdb.SetMaxOpenConns(1)
	db = tdb
	t.Cleanup(func() {
		db, deliverReceiptBridge = orig, origDelivery
		tdb.Close()
	})
	createTables()
	wsExec(t, tdb, `INSERT INTO accounts(id,name) VALUES (41,'Компания')`)
	wsExec(t, tdb, `INSERT INTO workspaces(id,account_id,name,is_main,created_at)
		VALUES (9,41,'Демонстрационная точка',1,'2026-12-01T10:00:00Z'),(10,41,'Вторая точка',0,'2026-12-01T10:00:00Z')`)
	wsExec(t, tdb, `INSERT INTO users (id,account_id,owner_account_id,workspace_id,data_account_id,username,password,role)
		VALUES (7,41,41,9,4100009,'owner','','owner'),(8,41,41,9,4100009,'cashier','','worker')`)

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(func(c *gin.Context) {
		user, _ := strconv.Atoi(c.GetHeader("Test-User"))
		c.Set("authedUserID", user)
	})
	router.GET("/settings/receipts", getReceiptSettings)
	router.PUT("/settings/receipts", setReceiptSettings)
	router.POST("/settings/receipts/test", testReceiptSettings)
	router.GET("/receipts/status", getReceiptStatus)
	router.GET("/sales/:id/receipt", getSaleReceipt)
	router.POST("/sales/:id/receipt/send", sendSaleReceipt)
	router.POST("/fixture/sales/:id/receipt", func(c *gin.Context) {
		c.JSON(http.StatusOK, receiptForPaidSale(c, parsePositiveInt(c.Param("id")), true))
	})
	deliverReceiptBridge = func(context.Context, receiptSettings, string, receiptBridgePayload) receiptBridgeOutcome {
		t.Fatal("unexpected access to the receipt bridge")
		return receiptBridgeOutcome{}
	}
	return router
}

func receiptTestRequest(router *gin.Engine, method, path, body string, user, workspace int) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Test-User", strconv.Itoa(user))
	req.Header.Set("X-Data-Account-ID", strconv.Itoa(workspace))
	result := httptest.NewRecorder()
	router.ServeHTTP(result, req)
	return result
}

func TestReceiptSettingsScopeAndToken(t *testing.T) {
	r := setupReceiptTest(t)
	assertSettings := func(w *httptest.ResponseRecorder, enabled, hasToken bool, endpoint string) {
		t.Helper()
		var got receiptSettingsView
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil ||
			got.Enabled != enabled || got.HasToken != hasToken || got.Endpoint != endpoint ||
			strings.Contains(w.Body.String(), "secret-token") {
			t.Fatalf("unexpected settings response: status %d, body %s", w.Code, w.Body)
		}
	}
	assertSettings(receiptTestRequest(r, "GET", "/settings/receipts", "", 7, receiptTestA), false, false, "")
	assertSettings(receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"enabled":true,"mode":"webhook","endpoint":"https://EXAMPLE.test:443/cash","token":"secret-token"}`, 7, receiptTestA),
		true, true, "https://example.test/cash")
	assertSettings(receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"shopName":"Новый заголовок","token":" "}`, 7, receiptTestA), true, true, "https://example.test/cash")
	assertSettings(receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"removeToken":true}`, 7, receiptTestA), true, false, "https://example.test/cash")
	assertSettings(receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"token":"secret-token"}`, 7, receiptTestA), true, true, "https://example.test/cash")
	assertSettings(receiptTestRequest(r, "GET", "/settings/receipts", "", 7, receiptTestB), false, false, "")
	assertSettings(receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"endpoint":"https://example.test/other"}`, 7, receiptTestA), true, false, "https://example.test/other")

	for _, route := range [][2]string{{"GET", "/settings/receipts"}, {"PUT", "/settings/receipts"}, {"POST", "/settings/receipts/test"}} {
		if w := receiptTestRequest(r, route[0], route[1], `{}`, 8, receiptTestA); w.Code != 403 {
			t.Fatalf("worker gained control of %s %s: %d", route[0], route[1], w.Code)
		}
	}
	var status map[string]any
	w := receiptTestRequest(r, "GET", "/receipts/status", "", 8, receiptTestB)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &status) != nil || len(status) != 5 ||
		status["enabled"] != true || status["shopName"] != "Новый заголовок" ||
		status["shopFont"] != "sans" || status["shopSize"] != "medium" || status["showBrand"] != true {
		t.Fatalf("worker status is not limited to their own point or leaked fields: %d %s", w.Code, w.Body)
	}
}

func TestReceiptAppearance(t *testing.T) {
	r := setupReceiptTest(t)
	assertSettings := func(point int, body, name, font, size string, brand, auto bool) {
		t.Helper()
		method := "PUT"
		if body == "" {
			method = "GET"
		}
		w := receiptTestRequest(r, method, "/settings/receipts", body, 7, point)
		var got receiptSettingsView
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.ShopName != name || got.ShopNameAuto != auto ||
			got.ShopFont != font || got.ShopSize != size || got.ShowBrand != brand {
			t.Fatalf("unexpected appearance in point %d: %s", point, w.Body)
		}
	}
	assertSettings(receiptTestA, "", "Демонстрационная точка", "sans", "medium", true, true)
	assertSettings(41, "", "Демонстрационная точка", "sans", "medium", true, true)
	assertSettings(receiptTestA, `{"shopFont":"italic","shopSize":"large","showBrand":false,"shopName":" Avelór "}`,
		"Avelór", "italic", "large", false, false)
	// Older registers only send the original fields.
	assertSettings(receiptTestA, `{"enabled":true,"mode":"print","shopName":"Avelór"}`, "Avelór", "italic", "large", false, false)
	assertSettings(receiptTestB, "", "Вторая точка", "sans", "medium", true, true)
	for _, invalid := range []string{
		`{"shopFont":"unknown"}`, `{"shopSize":"huge"}`, `{"showBrand":"false"}`,
		`{"shopName":"two\nlines"}`, `{"shopName":"` + strings.Repeat("Б", 101) + `"}`,
	} {
		if w := receiptTestRequest(r, "PUT", "/settings/receipts", invalid, 7, receiptTestA); w.Code != 400 {
			t.Fatalf("accepted invalid appearance: %s", invalid)
		}
	}
	assertSettings(receiptTestA, "", "Avelór", "italic", "large", false, false)
	assertSettings(receiptTestA, `{"shopName":"   "}`, "Демонстрационная точка", "italic", "large", false, true)
	assertSettings(receiptTestA, `{"shopSize":"small"}`, "Демонстрационная точка", "italic", "small", false, true)
	wsExec(t, db, `UPDATE workspaces SET name='Новое имя' WHERE id=9`)
	assertSettings(receiptTestA, "", "Новое имя", "italic", "small", false, true)
}

func TestReceiptAppearanceMigration(t *testing.T) {
	r := setupReceiptTest(t)
	wsExec(t, db, `INSERT INTO receipt_settings(account_id,enabled,shop_name) VALUES(?,1,'Старая кофейня')`, receiptTestA)
	wsExec(t, db, `ALTER TABLE receipt_settings DROP COLUMN shop_font`)
	wsExec(t, db, `ALTER TABLE receipt_settings DROP COLUMN shop_size`)
	wsExec(t, db, `ALTER TABLE receipt_settings DROP COLUMN show_brand`)
	createTables()
	cfg, err := readReceiptSettings(context.Background(), db, receiptTestA)
	if err != nil || !cfg.Enabled || cfg.ShopName != "Старая кофейня" || cfg.shopNameAuto ||
		cfg.ShopFont != "sans" || cfg.ShopSize != "medium" || !cfg.ShowBrand {
		t.Fatalf("incorrect defaults after migration: %v", err)
	}
	w := receiptTestRequest(r, "PUT", "/settings/receipts", `{"shopFont":"mono","showBrand":false}`, 7, receiptTestA)
	createTables()
	cfg, err = readReceiptSettings(context.Background(), db, receiptTestA)
	if w.Code != 200 || err != nil || cfg.ShopFont != "mono" || cfg.ShowBrand {
		t.Fatalf("appearance lost on restart: %v", err)
	}
}

func TestReceiptDraftCheckDoesNotSave(t *testing.T) {
	r := setupReceiptTest(t)
	calls := 0
	deliverReceiptBridge = func(ctx context.Context, cfg receiptSettings, key string, payload receiptBridgePayload) receiptBridgeOutcome {
		calls++
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) > receiptRequestBudget ||
			cfg.Endpoint != "https://example.test/cash" || cfg.token != "secret-test" ||
			!strings.HasPrefix(key, "okvion-receipt-test-") || payload.Event != "receipt.test" || payload.Receipt != nil {
			t.Fatal("unexpected test bridge call")
		}
		return receiptBridgeOutcome{sent: true, mayHaveSent: true}
	}
	if w := receiptTestRequest(r, "POST", "/settings/receipts/test",
		`{"mode":"webhook","endpoint":"https://example.test/cash","token":"secret-test"}`, 7, receiptTestA); w.Code != 200 {
		t.Fatalf("check failed: %d %s", w.Code, w.Body)
	}
	if w := receiptTestRequest(r, "POST", "/settings/receipts/test", `{"mode":"print"}`, 7, receiptTestA); w.Code != 400 {
		t.Fatalf("print mode must not check a gateway: %d", w.Code)
	}
	if calls != 1 || wsCount(t, db, "SELECT COUNT(*) FROM receipt_settings") != 0 ||
		wsCount(t, db, "SELECT COUNT(*) FROM receipt_deliveries") != 0 {
		t.Fatal("a draft test must not save settings or delivery state")
	}
}

func TestReceiptEndpointValidation(t *testing.T) {
	for _, bad := range []string{
		"http://example.test/", "https://localhost/", "https://example.localhost/",
		"https://127.0.0.1/", "https://127.0.0.1./", "https://[::1]/", "https://[::ffff:10.0.0.1]/",
		"https://168.63.129.16/", "https://169.254.169.254/metadata",
		"https://secret@example.test/", "https://example.test/?x=secret", "https://example.test/?",
		"https://example.test/#secret", "https://example.test:99999/",
	} {
		if _, err := normalizeReceiptEndpoint(bad); err != errReceiptEndpoint {
			t.Error("unsafe endpoint accepted or exposed in its validation error")
		}
	}
}

func TestPurchaseReceiptAppearsAfterPayment(t *testing.T) {
	r := setupReceiptTest(t)
	seedCheckoutShift(t, receiptTestA)
	r.POST("/sales", createSale)
	r.POST("/pending-sales", createPendingSale)
	r.POST("/pending-sales/:id/confirm", confirmPendingSale)
	post := func(path, body string) *httptest.ResponseRecorder {
		t.Helper()
		w := receiptTestRequest(r, "POST", path, body, 8, receiptTestA)
		if w.Code != http.StatusOK {
			t.Fatalf("POST %s: %d %s", path, w.Code, w.Body)
		}
		return w
	}
	const cashSale = `{"paymentType":"cash","cashGiven":300,"items":[{"name":"Чай","qty":2,"price":110}]}`
	if w := post("/sales", cashSale); strings.Contains(w.Body.String(), `"receipt":`) {
		t.Fatal("receipt issuance must start disabled")
	}
	if w := receiptTestRequest(r, "PUT", "/settings/receipts", `{"enabled":true,"mode":"print","shopName":"Кофе","shopFont":"serif","shopSize":"large","showBrand":false}`,
		7, receiptTestA); w.Code != http.StatusOK {
		t.Fatalf("enable print: %d %s", w.Code, w.Body)
	}
	open := post("/pending-sales", cashSale)
	var pending Sale
	if err := json.Unmarshal(open.Body.Bytes(), &pending); err != nil || pending.ID == 0 || strings.Contains(open.Body.String(), `"receipt":`) {
		t.Fatalf("pending order was not saved or issued a receipt before payment: %s", open.Body)
	}
	identifiedSale := strings.Replace(cashSale, "{", `{"clientRef":"printer-idempotency-0001",`, 1)
	completed := []*httptest.ResponseRecorder{
		post("/sales", identifiedSale),
		post("/pending-sales/"+strconv.Itoa(pending.ID)+"/confirm", `{"paymentType":"cash","cashGiven":300}`),
	}
	for _, w := range completed {
		var paid struct {
			ID      int              `json:"id"`
			Receipt *purchaseReceipt `json:"receipt"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &paid); err != nil || paid.Receipt == nil ||
			paid.Receipt.SaleID != paid.ID || paid.Receipt.Total != 220 || paid.Receipt.CashGiven != 300 ||
			paid.Receipt.ShopName != "Кофе" || paid.Receipt.ShopFont != "serif" || paid.Receipt.ShopSize != "large" || paid.Receipt.ShowBrand ||
			paid.Receipt.ManualOnly || paid.Receipt.Delivery != "print" || len(paid.Receipt.Items) != 1 || paid.Receipt.Items[0].Name != "Чай" {
			t.Fatalf("paid sale should contain its saved customer receipt: %s", w.Body)
		}
		history := receiptTestRequest(r, "GET", "/sales/"+strconv.Itoa(paid.ID)+"/receipt", "", 8, receiptTestA)
		var copy purchaseReceipt
		if json.Unmarshal(history.Body.Bytes(), &copy) != nil || !copy.ManualOnly ||
			copy.ShopName != paid.Receipt.ShopName || copy.receiptStyle != paid.Receipt.receiptStyle {
			t.Fatalf("history should return a styled manual copy: %s", history.Body)
		}
	}
	if retry := post("/sales", identifiedSale); !strings.Contains(retry.Body.String(), `"manualOnly":true`) {
		t.Fatalf("a retried payment must not print again: %s", retry.Body)
	}
}

func TestReceiptCashierUsesSavedName(t *testing.T) {
	r := setupReceiptTest(t)
	if w := receiptTestRequest(r, "PUT", "/settings/receipts", `{"enabled":true,"mode":"print"}`,
		7, receiptTestA); w.Code != http.StatusOK {
		t.Fatal(w.Body)
	}
	wsExec(t, db, `INSERT INTO employees (id,account_id,name)
		VALUES (71,4100009,'Магомед'),(72,4100010,'Другая точка')`)
	wsExec(t, db, `INSERT INTO sales (id,account_id,payment_type,employee_id,employee_name)
		VALUES (21,4100009,'cash',71,'Ахмед'),(22,4100009,'transfer',71,''),(23,4100009,'cash',72,'')`)
	check := func(id int, want string) {
		t.Helper()
		w := receiptTestRequest(r, "GET", "/sales/"+strconv.Itoa(id)+"/receipt", "", 8, receiptTestA)
		var receipt purchaseReceipt
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.EmployeeName != want {
			t.Fatalf("receipt %d must show %q: %d %s", id, want, w.Code, w.Body)
		}
	}
	check(21, "Ахмед")
	check(22, "Магомед")
	check(23, "")
	wsExec(t, db, `DELETE FROM employees WHERE id=71`)
	check(21, "Ахмед")
}

func TestReceiptDeliveryLifecycle(t *testing.T) {
	r := setupReceiptTest(t)
	w := receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"enabled":true,"mode":"webhook","shopName":"Точка на чеке","endpoint":"https://example.test/cash"}`, 7, receiptTestA)
	if w.Code != 200 {
		t.Fatalf("settings setup failed: %s", w.Body)
	}
	wsExec(t, db, `INSERT INTO sales (id,account_id,payment_type,subtotal,discount_amount,total,cash_given,created_at)
		VALUES (11,4100009,'cash',10,1,9,12,'2026-12-01T12:15:00Z'),
			(12,4100009,'debt',1,0,1,0,'2026-12-01T12:15:00Z'),
			(13,4100009,'transfer',1,0,1,0,'2026-12-01T12:15:00Z'),
			(14,4100009,'cash',10,1,9,12,'2026-12-01T12:15:00Z'),
			(15,4100009,'transfer',10,1,9,0,'2026-12-01T12:15:00Z')`)
	wsExec(t, db, `INSERT INTO sale_items (sale_id,name,qty,price,total)
		VALUES (11,'Кофе из исторического заказа',2,5,10),(14,'Чай',2,5,10),(15,'Какао',2,5,10)`)
	wsExec(t, db, `UPDATE sales SET employee_name='Ахмед' WHERE id=11`)
	calls := make(map[int]int)
	deliverReceiptBridge = func(_ context.Context, cfg receiptSettings, key string, payload receiptBridgePayload) receiptBridgeOutcome {
		body, err := json.Marshal(payload)
		receipt := payload.Receipt
		if err != nil || receipt == nil || payload.Event != "receipt.paid" ||
			key != receiptIdempotencyKey(receiptTestA, receipt.SaleID) || key == receiptIdempotencyKey(receiptTestB, receipt.SaleID) ||
			receipt.ShopName != "Точка на чеке" || receipt.CreatedAt != "2026-12-01T12:15:00Z" ||
			receipt.Subtotal != 10 || receipt.DiscountAmount != 1 || receipt.Total != 9 || len(receipt.Items) != 1 ||
			receipt.Items[0].Qty != 2 || receipt.Items[0].Price != 5 || receipt.Items[0].Total != 10 ||
			strings.Contains(string(body), "shopFont") || strings.Contains(string(body), "shopSize") || strings.Contains(string(body), "showBrand") ||
			strings.Contains(string(body), "pointId") || strings.Contains(string(body), "cashGiven") || strings.Contains(string(body), "employee") || strings.Contains(string(body), "Ахмед") || strings.Contains(string(body), "customer") {
			t.Fatalf("bad or overly detailed bridge request: %s", body)
		}
		if receipt.SaleID == 11 && receipt.Items[0].Name != "Кофе из исторического заказа" {
			t.Fatal("receipt uses live menu instead of saved sale items")
		}
		calls[receipt.SaleID]++
		if receipt.SaleID == 15 && calls[15] == 1 {
			return receiptBridgeOutcome{} // DNS/TLS failure before submission.
		}
		wantEndpoint := "https://example.test/cash"
		if receipt.SaleID == 15 {
			wantEndpoint = "https://example.test/new"
		}
		if cfg.Endpoint != wantEndpoint {
			t.Fatal("wrong origin for retry")
		}
		return receiptBridgeOutcome{sent: calls[receipt.SaleID] > 1, mayHaveSent: true}
	}
	assertDelivery := func(method, path, delivery string) {
		t.Helper()
		w := receiptTestRequest(r, method, path, "", 8, receiptTestA)
		var receipt purchaseReceipt
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.Delivery != delivery || receipt.SaleID == 0 || receipt.PointID != receiptTestA {
			t.Fatalf("%s %s expected %s: %d %s", method, path, delivery, w.Code, w.Body)
		}
	}

	// Historical and unpaid purchases never reach the bridge.
	assertDelivery("GET", "/sales/13/receipt", "print")
	assertDelivery("POST", "/sales/13/receipt/send", "print")
	if w := receiptTestRequest(r, "GET", "/sales/12/receipt", "", 8, receiptTestA); w.Code != 404 {
		t.Fatal("credit sales must not issue an electronic receipt")
	}
	if w := receiptTestRequest(r, "POST", "/sales/11/receipt/send", "", 7, receiptTestB); w.Code != 404 {
		t.Fatal("another point's sale was accessible")
	}

	assertDelivery("POST", "/fixture/sales/11/receipt", "failed")
	assertDelivery("GET", "/sales/11/receipt", "failed")
	assertDelivery("POST", "/fixture/sales/11/receipt", "failed")
	if calls[11] != 1 {
		t.Fatal("read or repeated payment triggered a receipt dispatch")
	}
	assertDelivery("POST", "/sales/11/receipt/send", "sent")
	assertDelivery("POST", "/sales/11/receipt/send", "sent")
	if calls[11] != 2 {
		t.Fatal("a successful delivery was dispatched twice")
	}

	assertDelivery("POST", "/fixture/sales/14/receipt", "failed")
	assertDelivery("POST", "/fixture/sales/15/receipt", "failed")
	if w := receiptTestRequest(r, "PUT", "/settings/receipts",
		`{"endpoint":"https://example.test/new","shopName":"Новое название"}`, 7, receiptTestA); w.Code != 200 {
		t.Fatalf("settings update failed: %s", w.Body)
	}
	assertDelivery("GET", "/sales/14/receipt", "blocked")
	assertDelivery("POST", "/sales/14/receipt/send", "blocked")
	assertDelivery("POST", "/sales/15/receipt/send", "sent")
	if calls[14] != 1 || calls[15] != 2 {
		t.Fatal("uncertain delivery escaped its destination binding or safe failure could not be retried")
	}
}
