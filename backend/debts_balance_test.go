package main

import (
	"fmt"
	"testing"
	"time"
)

func TestDebtsPaymentCentsArchiveAndReversal(t *testing.T) {
	call := cashTestAPI(t)
	wsExec(t, db, `INSERT INTO debt_customers(id,account_id,name) VALUES(5,101,'Мария'),(6,102,'Мария')`)
	wsExec(t, db, `INSERT INTO debts(id,account_id,customer_id,amount,status) VALUES
		(1,101,5,0.10,'open'),(2,101,5,0.20,'open'),(3,101,5,500,'paid'),(4,102,6,40,'open')`)
	call("POST", "/open", `{"openingCash":0}`, 200, nil)
	checkBalance := func(want float64) {
		t.Helper()
		var customers []DebtCustomer
		call("GET", "/customers", "", 200, &customers)
		if len(customers) != 1 || customers[0].ID != 5 || customers[0].DebtTotal != want {
			t.Fatalf("want balance %.2f, got %+v", want, customers)
		}
	}
	checkCash := func(want float64) {
		t.Helper()
		if s, ok := loadOpenShift(101); !ok || s.DebtCash != want || s.Expected != want {
			t.Fatalf("want debt cash %.2f, got %+v", want, s)
		}
	}

	checkBalance(0.30)
	call("POST", "/payments", `{"customerId":6,"amount":0.10}`, 404, nil)
	call("POST", "/debts/3/close", `{}`, 404, nil)
	for _, body := range []string{
		`{"customerId":5,"amount":0.31}`,
		`{"customerId":5,"amount":0.001}`,
		`{"customerId":5,"amount":0.10,"method":"unknown"}`,
		`{"customerId":5,"amount":0.10,"date":"2026-02-31"}`,
		`{"customerId":5,"amount":0.10,"date":"2999-01-01"}`,
	} {
		call("POST", "/payments", body, 400, nil)
	}
	checkBalance(0.30)
	today := time.Now().Format(time.DateOnly)
	partial := fmt.Sprintf(`{"customerId":5,"amount":0.10,"method":"cash","date":"%s","expectedRemaining":0.3}`, today)
	call("POST", "/payments", partial, 200, nil)
	call("POST", "/payments", partial, 409, nil)
	checkBalance(0.20)
	checkCash(0.10)
	call("POST", "/payments", `{"customerId":5,"amount":0.20,"method":"transfer","expectedRemaining":0.2}`, 200, nil)
	checkCash(0.10)
	checkBalance(0)
	call("POST", "/payments", `{"customerId":5,"amount":0.01}`, 400, nil)
	call("DELETE", "/debts/history", "", 200, nil)
	var customers []DebtCustomer
	call("GET", "/customers", "", 200, &customers)
	if len(customers) != 0 {
		t.Fatalf("archived customers still visible: %+v", customers)
	}
	checkCash(0.10)
	call("DELETE", "/payments/1", "", 200, nil)
	checkBalance(0.10)
	checkCash(0)
	var payments []DebtPayment
	call("GET", "/payments", "", 200, &payments)
	if len(payments) != 1 || payments[0].Amount != 0.20 || payments[0].Method != "transfer" {
		t.Fatalf("reopened customer journal: %+v", payments)
	}
	call("POST", "/debts/2/close", `{}`, 200, nil)
	checkBalance(0)
	checkCash(0.10)
	call("POST", "/debts/2/close", `{}`, 200, nil)
	checkCash(0.10)
	call("DELETE", "/debts/history", "", 200, nil)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	id, err := ensureDebtCustomerTx(tx, 101, "  мАРИЯ ", time.Now().Format(time.RFC3339))
	if err != nil || id != 5 {
		t.Fatalf("expected same customer 5, got %d: %v", id, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	checkBalance(0)
}

func TestDebtsDiscountAndItemIsolation(t *testing.T) {
	call := cashTestAPI(t)
	wsExec(t, db, `INSERT INTO debt_customers(id,account_id,name) VALUES (10,101,'Иван')`)
	wsExec(t, db, `INSERT INTO sales(id,account_id,payment_type,subtotal,total) VALUES
		(21,101,'debt',300,270),(22,102,'debt',450,450)`)
	wsExec(t, db, `INSERT INTO sale_items(sale_id,name,total) VALUES
		(21,'Чай',100),(21,'Кофе',200),(22,'Другая точка',450)`)
	wsExec(t, db, `INSERT INTO debts(account_id,customer_id,sale_id,amount) VALUES
		(101,10,22,450),(101,10,21,270)`)
	var debts []DebtRecord
	call("GET", "/debts", "", 200, &debts)
	if len(debts) != 2 || len(debts[0].Items) != 2 || len(debts[1].Items) != 0 {
		t.Fatalf("expected one scoped sale and no foreign items: %+v", debts)
	}
	if debts[0].Items[0].NetTotal != 90 || debts[0].Items[1].NetTotal != 180 {
		t.Fatalf("line items lost discount: %+v", debts[0])
	}
}
