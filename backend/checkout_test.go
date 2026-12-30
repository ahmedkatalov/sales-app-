package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func checkoutFixture(t *testing.T) func(string, string, string, int, any) {
	t.Helper()
	r := setupReceiptTest(t)
	seedCheckoutShift(t, receiptTestA)
	r.POST("/sales", createSale)
	r.GET("/sales", getSales)
	r.GET("/sales/stats", getSalesStats)
	r.POST("/pending-sales", createPendingSale)
	r.POST("/pending-sales/:id/confirm", confirmPendingSale)
	r.DELETE("/pending-sales/:id", deletePendingSale)
	r.POST("/public/orders", receiveOnlineOrder)
	r.GET("/online-orders", getOnlineOrders)
	r.POST("/online-orders/:id/status", setOnlineOrderStatus)
	return func(method, path, body string, status int, dest any) {
		t.Helper()
		w := receiptTestRequest(r, method, path, body, 8, receiptTestA)
		if w.Code != status {
			t.Fatalf("%s %s %s: got %d want %d: %s", method, path, body, w.Code, status, w.Body)
		}
		if dest != nil {
			if err := json.Unmarshal(w.Body.Bytes(), dest); err != nil {
				t.Fatalf("read %s: %v: %s", path, err, w.Body)
			}
		}
	}
}

func TestCheckoutRejectsInvalidPaymentsBeforeStockMovement(t *testing.T) {
	call := checkoutFixture(t)
	wsExec(t, db, "INSERT INTO cards(id,account_id,name,archived) VALUES (10,?,'Другая точка',0),(11,?,'Архив',1)", receiptTestB, receiptTestA)
	wsExec(t, db, "INSERT INTO menu_products(id,account_id,name,price) VALUES(20,?,'Чужой товар',10)", receiptTestB)
	for _, payment := range []string{
		`"paymentType":"cash","cashGiven":9.99`, `"paymentType":"cash","cashGiven":0`,
		`"paymentType":"cash","cashGiven":9.999`,
		`"paymentType":"cash","discountPercent":101`, `"paymentType":"cash","cashGiven":-5`,
		`"paymentType":"transfer","cardId":10`, `"paymentType":"transfer","cardId":11`,
		`"paymentType":"debt","customerName":" "`, `"paymentType":"other"`,
	} {
		call("POST", "/sales", `{`+payment+`,"items":[{"name":"Чай","qty":1,"price":10}]}`, 400, nil)
	}
	call("POST", "/sales", `{"paymentType":"cash","items":[{"productId":20,"qty":1,"price":10}]}`, 400, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM sales") != 0 {
		t.Fatal("invalid payments committed")
	}
	var sale Sale
	call("POST", "/sales", `{"paymentType":"cash","items":[{"name":"По весу","qty":0.5,"price":2.01}]}`, 200, &sale)
	if sale.Total != 1.01 || sale.CashGiven != sale.Total || sale.ChangeAmount != 0 {
		t.Fatalf("exact payment: %+v", sale)
	}
}

func TestAllocateLegacySaleWithoutSubtotal(t *testing.T) {
	s := Sale{Total: 15.01, Items: []SaleItem{{Total: 10}, {Total: 0}, {Total: 10}}}
	allocateSaleRevenue(&s)
	if s.Items[0].NetTotal != 7.51 || s.Items[1].NetTotal != 0 || s.Items[2].NetTotal != 7.50 {
		t.Fatalf("legacy sale: %+v", s)
	}
}

func TestSaleAllocatesDiscountAndKeepsFreeBatchCost(t *testing.T) {
	call := checkoutFixture(t)
	wsExec(t, db, `INSERT INTO menu_products(id,account_id,name,price,cost,is_extra) VALUES (1,?1,'Чай',0.05,4,0),(2,?1,'Лимон',0.05,0,1)`, receiptTestA)
	wsExec(t, db, `INSERT INTO warehouse_items(id,account_id,name,quantity,unit_cost) VALUES (1,?,'Чай',4,4)`, receiptTestA)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,unit_cost,created_at)
		VALUES (?1,1,2,2,0,'2026-03-01'),(?1,1,2,2,8,'2026-03-02')`, receiptTestA)
	wsExec(t, db, `INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,quantity) VALUES(?,1,1,1)`, receiptTestA)
	const body = `{"paymentType":"cash","discountPercent":10,"items":[{"productId":1,"qty":1,"price":0.05},{"productId":2,"qty":1,"price":0.05}]}`
	var sale, pending Sale
	call("POST", "/sales", body, 200, &sale)
	call("POST", "/pending-sales", body, 200, &pending)
	var paid Sale
	call("POST", fmt.Sprintf("/pending-sales/%d/confirm", pending.ID), `{"paymentType":"cash"}`, 200, &paid)
	var history []Sale
	call("GET", "/sales", "", 200, &history)
	for _, s := range append(history, sale, paid) {
		if s.Total != 0.09 || s.DiscountAmount != 0.01 || len(s.Items) != 2 || s.Items[0].Cost != 0 || math.Round((s.Items[0].NetTotal+s.Items[1].NetTotal)*100) != 9 {
			t.Fatalf("wrong allocation: %+v", s)
		}
	}
	var stats struct {
		TotalRevenue, ExtraRevenue, TotalCost float64
		TopProducts                           []productSales
	}
	call("GET", "/sales/stats", "", 200, &stats)
	if stats.TotalRevenue != 0.18 || len(stats.TopProducts) != 1 || math.Round(100*(stats.TopProducts[0].Revenue+stats.ExtraRevenue)) != 18 || stats.TotalCost != 0 {
		t.Fatalf("stats don't reconcile: %+v", stats)
	}
	if wsCount(t, db, "SELECT ROUND(SUM(price*qty)*100) FROM items") != 18 {
		t.Fatal("monthly revenue differs")
	}
}

func TestOnlineOrderAndPendingRetries(t *testing.T) {
	call := checkoutFixture(t)
	wsExec(t, db, `INSERT INTO account_settings(account_id,order_intake_key) VALUES(?,'fixture-key')`, receiptTestA)
	const order = `{"key":"fixture-key","externalId":"web-1","items":[{"name":"Чай","qty":2,"price":50}]}`
	var received struct {
		ID     int
		Status string
	}
	call("POST", "/public/orders", order, 200, &received)
	id := received.ID
	call("POST", "/public/orders", order, 200, &received)
	if received.Status != "duplicate" || id == 0 {
		t.Fatalf("retry of public order: %+v", received)
	}
	makeBody := func(ref string) string {
		return fmt.Sprintf(`{"clientRef":"%s","onlineOrderId":%d,"paymentType":"cash","items":[{"name":"Чай","qty":2,"price":50}]}`, ref, id)
	}
	var pending, again PendingSale
	call("POST", "/pending-sales", makeBody("pending-1"), 200, &pending)
	call("POST", "/pending-sales", makeBody("pending-1"), 200, &again)
	if again.ID != pending.ID || wsCount(t, db, "SELECT COUNT(*) FROM pending_sales") != 1 {
		t.Fatal("duplicate pending sale")
	}
	call("POST", "/sales", makeBody("other-pos"), 409, nil)
	call("POST", fmt.Sprintf("/online-orders/%d/status", id), `{"status":"accepted"}`, 409, nil)
	var available []any
	call("GET", "/online-orders", "", 200, &available)
	if len(available) != 0 {
		t.Fatal("reserved online order still offered")
	}
	call("DELETE", fmt.Sprintf("/pending-sales/%d", pending.ID), "", 200, nil)
	call("GET", "/online-orders", "", 200, &available)
	if len(available) != 1 {
		t.Fatal("canceled order missing from queue")
	}
	call("POST", "/pending-sales", makeBody("pending-1"), 409, nil)
	call("POST", "/pending-sales", makeBody("pending-2"), 200, &pending)
	path := fmt.Sprintf("/pending-sales/%d/confirm", pending.ID)
	call("POST", path, `{"paymentType":"cash","cashGiven":99.99}`, 400, nil)
	call("POST", path, `{"paymentType":"cash","cashGiven":100}`, 200, nil)
	call("POST", "/pending-sales", makeBody("pending-2"), 409, nil)
	call("POST", "/sales", makeBody("other-pos"), 409, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM sales") != 1 || wsCount(t, db, "SELECT COUNT(*) FROM online_orders WHERE status='done'") != 1 {
		t.Fatal("order not completed exactly once")
	}
}

func TestConcurrentCheckoutRetry(t *testing.T) {
	r := setupReceiptTest(t)
	seedCheckoutShift(t, receiptTestA)
	r.POST("/sales", createSale)
	const body = `{"clientRef":"same","paymentType":"cash","cashGiven":200,"discountPercent":10,"items":[{"name":"Чай","qty":1,"price":180.05}]}`
	responses := make([]*httptest.ResponseRecorder, 6)
	var wg sync.WaitGroup
	for i := range responses {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			responses[i] = receiptTestRequest(r, "POST", "/sales", body, 8, receiptTestA)
		}(i)
	}
	wg.Wait()
	for _, w := range responses {
		var s Sale
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &s) != nil || s.ID != 1 || s.Total != 162.04 || s.ChangeAmount != 37.96 {
			t.Fatalf("retry response: %d %s", w.Code, w.Body)
		}
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM sales") != 1 || wsCount(t, db, "SELECT SUM(qty) FROM items") != 1 {
		t.Fatal("duplicate sale or analytics entry")
	}
}

func TestLedgerBusinessMonthAndPointIsolation(t *testing.T) {
	r := setupReceiptTest(t)
	wsExec(t, db, `INSERT INTO account_settings(account_id,day_start_hour) VALUES(?,6)`, receiptTestA)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	night := time.Date(2026, time.March, 1, 5, 59, 59, 0, time.Local)
	for i, month := range []string{"2026-02", "2026-03"} {
		got, err := saleLedgerMonth(tx, receiptTestA, night.Add(time.Duration(i)*time.Second).Format(time.RFC3339))
		if err != nil || got != month {
			t.Fatalf("got %q want %q err %v", got, month, err)
		}
	}
	tx.Rollback()
	r.POST("/product-types", createProductType)
	r.POST("/product-categories", createProductCategory)
	r.POST("/employees", createEmployee)
	r.POST("/folders", createFolder)
	for path, table := range map[string]string{"/product-types": "product_types", "/product-categories": "product_categories", "/employees": "employees", "/folders": "folders"} {
		w := receiptTestRequest(r, "POST", path, fmt.Sprintf(`{"accountId":%d,"name":"Тест"}`, receiptTestB), 7, receiptTestA)
		if w.Code != 200 || wsCount(t, db, "SELECT COUNT(*) FROM "+table+" WHERE account_id=?", receiptTestA) != 1 {
			t.Fatalf("wrong point %s: %d %s", path, w.Code, w.Body)
		}
	}
}
