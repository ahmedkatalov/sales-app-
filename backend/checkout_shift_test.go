package main

import (
	"strings"
	"testing"
	"time"
)

func seedCheckoutShift(t *testing.T, accID int) {
	t.Helper()
	wsExec(t, db, "INSERT INTO cash_shifts(account_id,opening_cash,opened_at) VALUES (?,0,?)", accID, time.Now().Format(time.RFC3339))
}

func TestCheckoutRequiresCurrentShift(t *testing.T) {
	r := setupReceiptTest(t)
	r.POST("/sales", createSale)
	r.POST("/pending-sales", createPendingSale)
	r.POST("/pending-sales/:id/confirm", confirmPendingSale)
	r.POST("/open", openCashShift)
	post := func(path, body string, status int) {
		t.Helper()
		w := receiptTestRequest(r, "POST", path, body, 8, receiptTestA)
		if w.Code != status || status == 409 && !strings.Contains(w.Body.String(), "shift_required") {
			t.Fatalf("POST %s: %d %s", path, w.Code, w.Body)
		}
	}
	const sale = `{"clientRef":"tea","paymentType":"cash","items":[{"name":"Чай","qty":1,"price":90}]}`
	const confirm = "/pending-sales/1/confirm"
	seedCheckoutShift(t, receiptTestB)
	post("/sales", sale, 409)
	post("/pending-sales", strings.Replace(sale, "tea", "later", 1), 200)
	post(confirm, `{"paymentType":"cash"}`, 409)
	post("/open", `{"openingCash":200.50}`, 200)
	post("/sales", `{"shiftId":1,`+sale[1:], 409)
	post(confirm, `{"paymentType":"cash","shiftId":1}`, 409)
	if wsCount(t, db, "SELECT COUNT(*) FROM sales") != 0 || wsCount(t, db, "SELECT COUNT(*) FROM pending_sales") != 1 {
		t.Fatal("rejected payments must leave the order and sales journal untouched")
	}
	post("/sales", `{"shiftId":2,`+sale[1:], 200)
	post(confirm, `{"paymentType":"cash","shiftId":2}`, 200)
	s, _, err := currentCashShift(receiptTestA)
	if err != nil || s == nil || s.Expected != 380.50 {
		t.Fatalf("wrong cash balance: %+v, %v", s, err)
	}
	wsExec(t, db, "UPDATE cash_shifts SET opened_at=? WHERE account_id=?", time.Now().AddDate(0, 0, -1).Format(time.RFC3339), receiptTestA)
	post("/sales", strings.Replace(sale, "tea", "other", 1), 409)
	// An acknowledged-but-lost response can still be retrieved after reset.
	post("/sales", sale, 200)
	if wsCount(t, db, "SELECT COUNT(*) FROM sales") != 2 {
		t.Fatal("retry after rollover duplicated a sale")
	}
}
