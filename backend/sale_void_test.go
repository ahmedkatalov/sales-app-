package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const saleToVoid = `{"paymentType":"cash","clientRef":"owner-correction-1","discountPercent":10,"items":[{"productId":1,"qty":2,"price":150}]}`

func voidFixture(t *testing.T) *gin.Engine {
	t.Helper()
	r := setupReceiptTest(t)
	r.DELETE("/sales/:id", voidSale)
	r.POST("/sales", createSale)
	r.GET("/sales", getSales)
	r.GET("/sales/stats", getSalesStats)
	r.GET("/sales/daily", getSalesDaily)
	r.POST("/pending-sales", createPendingSale)
	r.POST("/pending-sales/:id/confirm", confirmPendingSale)
	r.GET("/debts", getDebts)
	wsExec(t, db, `INSERT INTO users(id,account_id,owner_account_id,workspace_id,data_account_id,username,password,role)
		VALUES (9,41,41,9,4100009,'admin','','branch_admin'), (10,42,42,0,42,'another','','owner')`)
	wsExec(t, db, `INSERT INTO menu_products(id,account_id,name,type,price) VALUES (1,?,'Латте','drink',150)`, receiptTestA)
	wsExec(t, db, `INSERT INTO warehouse_items(id,account_id,name,quantity,unit_cost) VALUES (1,?,'Молоко',10,5)`, receiptTestA)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,unit_cost,created_at)
		VALUES (?1,1,1,1,5,'2021-01-01'), (?1,1,9,9,8,'2021-01-02')`, receiptTestA)
	wsExec(t, db, `INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,quantity) VALUES (?,1,1,1)`, receiptTestA)
	wsExec(t, db, `INSERT INTO cash_shifts(account_id, opening_cash, opened_at) VALUES (?,100,?)`, receiptTestA, time.Now().Format(time.RFC3339))
	wsExec(t, db, `INSERT INTO receipt_settings(account_id,enabled) VALUES (?,1)`, receiptTestA)
	return r
}

func voidRequest(t *testing.T, r *gin.Engine, method, path, body string, status int) string {
	t.Helper()
	w := receiptTestRequest(r, method, path, body, 7, receiptTestA)
	if w.Code != status {
		t.Fatalf("%s %s: got %d want %d: %s", method, path, w.Code, status, w.Body)
	}
	return w.Body.String()
}

func assertVoidTotals(t *testing.T, sales, milk, cash, qty float64) {
	t.Helper()
	var gotSales, gotMilk, gotQty float64
	if err := db.QueryRow(`SELECT (SELECT IFNULL(SUM(total),0) FROM active_sales WHERE account_id=?),
	(SELECT quantity FROM warehouse_items WHERE id=1), (SELECT IFNULL(SUM(qty),0) FROM items)`, receiptTestA).Scan(&gotSales, &gotMilk, &gotQty); err != nil {
		t.Fatal(err)
	}
	shift, err := readOpenShift(db, receiptTestA, time.Now().Format(time.RFC3339))
	if err != nil {
		t.Fatal(err)
	}
	if gotSales != sales || gotMilk != milk || shift.Expected != cash || gotQty != qty {
		t.Fatalf("got sales/stock/shift/ledger %.2f/%.2f/%.2f/%.2f want %.2f/%.2f/%.2f/%.2f", gotSales, gotMilk, shift.Expected, gotQty, sales, milk, cash, qty)
	}
}

func TestVoidSaleOwnerAndPoint(t *testing.T) {
	r := voidFixture(t)
	voidRequest(t, r, "POST", "/sales", saleToVoid, 200)
	for _, tc := range []struct{ user, point, code int }{{8, receiptTestA, 403}, {9, receiptTestA, 403}, {7, receiptTestB, 404}, {10, receiptTestA, 403}} {
		if w := receiptTestRequest(r, "DELETE", "/sales/1", "", tc.user, tc.point); w.Code != tc.code {
			t.Fatalf("permission or point %+v: %d %s", tc, w.Code, w.Body)
		}
	}
	voidRequest(t, r, "DELETE", "/sales/0", "", 400)
	assertVoidTotals(t, 270, 8, 370, 2)
	// The receipt consumed two different lots. The current recipe must not be used.
	wsExec(t, db, `UPDATE product_recipes SET quantity=15`)
	voidRequest(t, r, "GET", "/sales/1/receipt", "", 200)
	result := voidRequest(t, r, "DELETE", "/sales/1", "", 200)
	if !strings.Contains(result, `"warning":""`) {
		t.Fatal(result)
	}
	assertVoidTotals(t, 0, 10, 100, 0)
	var audit, restored int
	if err := db.QueryRow(`SELECT voided_by, (SELECT count(*) FROM sale_stock WHERE restored_at!='') FROM sales WHERE id=1 AND voided_at!=''`).Scan(&audit, &restored); err != nil || audit != 7 || restored != 2 {
		t.Fatalf("audit %d restored %d: %v", audit, restored, err)
	}
	for path, want := range map[string]string{"/sales": "[]", "/sales/daily": `{"days":[]}`} {
		if body := voidRequest(t, r, "GET", path, "", 200); body != want {
			t.Fatalf("voided sale in %s: %s", path, body)
		}
	}
	if len(queryRecentSales(receiptTestA, 20)) != 0 {
		t.Fatal("voided sale in assistant report")
	}
	var stats struct {
		SalesCount              int
		TotalRevenue, TotalCost float64
	}
	if err := json.Unmarshal([]byte(voidRequest(t, r, "GET", "/sales/stats", "", 200)), &stats); err != nil || stats.SalesCount != 0 || stats.TotalRevenue != 0 || stats.TotalCost != 0 {
		t.Fatalf("stats %+v %v", stats, err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	flow, err := readMoneyFlow(tx, receiptTestA, "", "", "", false)
	tx.Rollback()
	if err != nil || flow.salesCash != 0 {
		t.Fatalf("cash report: %+v %v", flow, err)
	}
	voidRequest(t, r, "GET", "/sales/1/receipt", "", 404)
	voidRequest(t, r, "POST", "/sales/1/receipt/send", "{}", 404)
	voidRequest(t, r, "POST", "/sales", saleToVoid, 409)
	voidRequest(t, r, "DELETE", "/sales/1", "", 200)
	assertVoidTotals(t, 0, 10, 100, 0)
}

func TestVoidSaleKeepsClosedShiftSnapshot(t *testing.T) {
	r := voidFixture(t)
	voidRequest(t, r, "POST", "/sales", saleToVoid, 200)
	wsExec(t, db, `UPDATE cash_shifts SET status='closed', closed_at=?, cash_sales=270, expected_cash=370, counted_cash=370`, time.Now().Format(time.RFC3339))
	if body := voidRequest(t, r, "DELETE", "/sales/1", "", 200); !strings.Contains(body, "закрытой смены") {
		t.Fatal(body)
	}
	var cash, expected, counted float64
	if err := db.QueryRow(`SELECT cash_sales, expected_cash, counted_cash FROM cash_shifts WHERE status='closed'`).Scan(&cash, &expected, &counted); err != nil || cash != 270 || expected != 370 || counted != 370 {
		t.Fatalf("closed shift: %v %v %v, %v", cash, expected, counted, err)
	}
}

func TestVoidLegacySaleAfterMigration(t *testing.T) {
	r := voidFixture(t)
	voidRequest(t, r, "POST", "/sales", saleToVoid, 200)
	// Simulate the schema before voids were introduced, with no stock history.
	wsExec(t, db, `DROP VIEW active_sales`)
	wsExec(t, db, `DROP TABLE sale_stock`)
	wsExec(t, db, `ALTER TABLE sales DROP COLUMN ledger_month`)
	wsExec(t, db, `ALTER TABLE sales DROP COLUMN voided_at`)
	wsExec(t, db, `ALTER TABLE sales DROP COLUMN voided_by`)
	wsExec(t, db, `ALTER TABLE sale_items DROP COLUMN net_total`)
	wsExec(t, db, `ALTER TABLE sale_items DROP COLUMN ledger_item_id`)
	wsExec(t, db, `DELETE FROM warehouse_movements`)
	createTables()
	assertVoidTotals(t, 270, 8, 370, 2)
	if body := voidRequest(t, r, "DELETE", "/sales/1", "", 200); !strings.Contains(body, `"stockReview":true`) || !strings.Contains(body, "Склад не изменён") {
		t.Fatal(body)
	}
	createTables()
	assertVoidTotals(t, 0, 8, 100, 0)
}

func TestVoidPendingSaleAndRollback(t *testing.T) {
	r := voidFixture(t)
	voidRequest(t, r, "POST", "/pending-sales", saleToVoid, 200)
	wsExec(t, db, `DELETE FROM product_recipes`)
	voidRequest(t, r, "POST", "/pending-sales/1/confirm", `{"paymentType":"cash"}`, 200)
	assertVoidTotals(t, 270, 8, 370, 2)
	wsExec(t, db, `CREATE TRIGGER fail_void BEFORE UPDATE OF voided_at ON sales BEGIN SELECT RAISE(ABORT,'rollback test'); END`)
	voidRequest(t, r, "DELETE", "/sales/1", "", 500)
	assertVoidTotals(t, 270, 8, 370, 2)
	wsExec(t, db, `DROP TRIGGER fail_void`)
	results := make(chan string, 2)
	for attempt := 0; attempt < 2; attempt++ {
		go func() {
			w := receiptTestRequest(r, "DELETE", "/sales/1", "", 7, receiptTestA)
			results <- fmt.Sprintf("%d %s", w.Code, w.Body.String())
		}()
	}
	a, b := <-results, <-results
	if !strings.HasPrefix(a, "200 ") || !strings.HasPrefix(b, "200 ") || strings.Count(a+b, "alreadyVoided") != 1 {
		t.Fatalf("%s / %s", a, b)
	}
	assertVoidTotals(t, 0, 10, 100, 0)
}

func TestVoidDebtSaleProtectsPayments(t *testing.T) {
	r := voidFixture(t)
	body := strings.Replace(saleToVoid, `"cash"`, `"debt","customerName":"Покупатель"`, 1)
	voidRequest(t, r, "POST", "/sales", body, 200)
	wsExec(t, db, `INSERT INTO debt_payments(account_id,customer_id,amount,created_at) VALUES (?,1,50,?)`, receiptTestA, time.Now().Format(time.RFC3339))
	voidRequest(t, r, "DELETE", "/sales/1", "", 409)
	assertVoidTotals(t, 270, 8, 150, 2)
	wsExec(t, db, `DELETE FROM debt_payments`)
	voidRequest(t, r, "DELETE", "/sales/1", "", 200)
	if body := voidRequest(t, r, "GET", "/debts", "", 200); body != "[]" {
		t.Fatal(body)
	}
	assertVoidTotals(t, 0, 10, 100, 0)
}

func TestVoidSalePrintAndBridge(t *testing.T) {
	r := voidFixture(t)
	voidRequest(t, r, "POST", "/sales", saleToVoid, 200)
	wsExec(t, db, `INSERT INTO receipt_print_jobs(account_id,station_key,request_id,sale_id,status,updated_at)
		VALUES (?1,'printer','job1',1,'claimed',?2),(?1,'printer','job2',1,'queued',?2)`, receiptTestA, time.Now().Unix())
	voidRequest(t, r, "DELETE", "/sales/1", "", 409)
	wsExec(t, db, `UPDATE receipt_print_jobs SET status='sent' WHERE status='claimed'`)
	wsExec(t, db, `INSERT INTO receipt_deliveries(account_id,sale_id,status,attempt_id,endpoint,shop_name,updated_at)
		VALUES (?,1,'sending','id','https://example.test','Моя точка',?)`, receiptTestA, time.Now().Unix())
	voidRequest(t, r, "DELETE", "/sales/1?bridgeChecked=1", "", 409)
	wsExec(t, db, `UPDATE receipt_deliveries SET status='sent'`)
	if body := voidRequest(t, r, "DELETE", "/sales/1", "", 409); !strings.Contains(body, "receipt_bridge") {
		t.Fatal(body)
	}
	assertVoidTotals(t, 270, 8, 370, 2)
	voidRequest(t, r, "DELETE", "/sales/1?bridgeChecked=1", "", 200)
	var status string
	if err := db.QueryRow(`SELECT status FROM receipt_print_jobs WHERE request_id='job2'`).Scan(&status); err != nil || status != "failed" {
		t.Fatalf("queue %s: %v", status, err)
	}
	assertVoidTotals(t, 0, 10, 100, 0)
}
