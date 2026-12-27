package main

import (
	"fmt"
	"testing"

	"github.com/gin-gonic/gin"
)

const (
	testAIPurchasePath = "/ai/warehouse/purchase?accountId=101"
	testAIPurchaseRef  = "20341174-f042-4b6c-a428-e1f1b3d90b22"
	testSyrupLine      = `{"id":31,"name":"Сироп","quantity":3,"unit":"ml","price":10.10}`
	testCoffeeLine     = `{"id":0,"name":"Кофе в зёрнах","quantity":500,"unit":"g","price":20.20}`
)

func aiPurchaseRouter(t *testing.T) *gin.Engine {
	t.Helper()
	r := operatorRouter(t)
	r.POST("/ai/warehouse/purchase", applyAssistantPurchase)
	wsExec(t, db, `INSERT INTO employees(id,account_id,name) VALUES(7,101,'Мария')`)
	return r
}

func aiPurchaseBody(lines string) string {
	return `{"items":[` + lines + `],"purchaseRef":"` + testAIPurchaseRef + `","employeeId":7,"paymentSource":"card"}`
}

func TestAIPurchaseLinkedExpense(t *testing.T) {
	r := aiPurchaseRouter(t)
	// A receipt reference only identifies a purchase within its point.
	wsExec(t, db, `INSERT INTO global_expenses(account_id,name,amount,purchase_ref) VALUES(202,'Чужой расход',75,?)`, testAIPurchaseRef)
	body := aiPurchaseBody(testSyrupLine + "," + testCoffeeLine)
	var result struct {
		Items   []WarehouseItem `json:"items"`
		Expense GlobalExpense   `json:"expense"`
	}
	stockRequest(t, r, "POST", testAIPurchasePath, body, 200, &result)
	if len(result.Items) != 2 || result.Items[0].ID != 31 || result.Items[0].Name != "Сироп" ||
		result.Items[1].ID <= 0 || result.Items[1].Name != "Кофе в зёрнах" {
		t.Fatalf("unexpected receipt lines or order: %+v", result.Items)
	}
	expense := result.Expense
	if expense.ID <= 0 || expense.Amount != 30.30 || expense.PaymentSource != "card" {
		t.Fatalf("unexpected expense: %+v", expense)
	}
	stockRequest(t, r, "POST", testAIPurchasePath, body, 409, nil)
	assertStockBalance(t, 4, 20.10)
	if wsCount(t, db, `SELECT COUNT(*) FROM global_expenses WHERE account_id=101`) != 1 ||
		wsCount(t, db, `SELECT COUNT(*) FROM global_expenses WHERE account_id=101 AND id=? AND purchase_ref=?
			AND amount=30.30 AND payment_source='card' AND employee_id=7 AND category='products'`, expense.ID, testAIPurchaseRef) != 1 ||
		wsCount(t, db, `SELECT COUNT(*) FROM stock_batches WHERE account_id=101 AND purchase_ref=?`, testAIPurchaseRef) != 2 ||
		wsCount(t, db, `SELECT COUNT(*) FROM warehouse_movements WHERE account_id=101 AND movement_type='in'`) != 2 {
		t.Fatal("expected exactly one linked expense, two batches and two movements")
	}
	for i, want := range []struct{ price, qty float64 }{{10.10, 3}, {20.20, 500}} {
		line := result.Items[i]
		if line.LastBatchID <= 0 || wsCount(t, db, `SELECT COUNT(*) FROM stock_batches
			WHERE account_id=101 AND id=? AND warehouse_item_id=? AND purchase_ref=? AND purchase_price=? AND quantity=?`,
			line.LastBatchID, line.ID, testAIPurchaseRef, want.price, want.qty) != 1 {
			t.Fatalf("wrong batch for line %d: %+v", i, line)
		}
	}
	if wsCount(t, db, `SELECT COUNT(*) FROM warehouse_items WHERE account_id=101 AND id=? AND unit='g' AND quantity=500 AND price=20.20`, result.Items[1].ID) != 1 {
		t.Fatal("new item missing or wrong stock balance")
	}

	// The receipt's batch ID must work with the existing selective undo action.
	stockRequest(t, r, "DELETE", fmt.Sprintf("/items/31/batches/%d", result.Items[0].LastBatchID), "", 200, nil)
	assertStockBalance(t, 1, 10)
	if wsCount(t, db, `SELECT COUNT(*) FROM global_expenses WHERE account_id=101 AND id=? AND amount=20.20`, expense.ID) != 1 ||
		wsCount(t, db, `SELECT COUNT(*) FROM global_expenses WHERE account_id=202 AND amount=75`) != 1 {
		t.Fatal("partial reversal charged the wrong amount or point")
	}
}

func assertAIPurchaseRolledBack(t *testing.T) {
	t.Helper()
	assertStockBalance(t, 1, 10)
	if wsCount(t, db, `SELECT COUNT(*) FROM warehouse_items WHERE name='Кофе в зёрнах'`) != 0 ||
		wsCount(t, db, `SELECT COUNT(*) FROM stock_batches`) != 1 ||
		wsCount(t, db, `SELECT COUNT(*) FROM warehouse_movements`) != 0 ||
		wsCount(t, db, `SELECT COUNT(*) FROM global_expenses`) != 0 {
		t.Fatal("a failed purchase left a new item, batch, movement or expense")
	}
}

func TestAIPurchaseRollback(t *testing.T) {
	for name, trigger := range map[string]string{
		"second_line": `CREATE TRIGGER reject_batch BEFORE INSERT ON stock_batches
			WHEN NEW.warehouse_item_id != 31 BEGIN SELECT RAISE(ABORT, 'second batch'); END`,
		"expense": `CREATE TRIGGER reject_expense BEFORE INSERT ON global_expenses BEGIN SELECT RAISE(ABORT, 'expense'); END`,
	} {
		t.Run(name, func(t *testing.T) {
			r := aiPurchaseRouter(t)
			wsExec(t, db, trigger)
			stockRequest(t, r, "POST", testAIPurchasePath, aiPurchaseBody(testSyrupLine+","+testCoffeeLine), 500, nil)
			assertAIPurchaseRolledBack(t)
		})
	}
}

func TestAIPurchaseRejectsInvalidSecondLine(t *testing.T) {
	r := aiPurchaseRouter(t)
	for _, tc := range []struct {
		name, line string
		status     int
	}{
		{"foreign", `{"id":36,"name":"Чужое","quantity":1,"unit":"ml","price":10}`, 409},
		{"hidden", `{"id":35,"name":"Скрытое","quantity":1,"unit":"g","price":10}`, 409},
		{"deleted", `{"id":34,"name":"Удалённое","quantity":1,"unit":"g","price":10}`, 409},
		{"renamed", `{"id":32,"name":"Молоко кокосовое","quantity":1,"unit":"ml","price":10}`, 409},
		{"unit", `{"id":32,"name":"Молоко","quantity":1,"unit":"g","price":10}`, 409},
		{"zero_price", `{"id":32,"name":"Молоко","quantity":1,"unit":"ml","price":0}`, 400},
		{"sub_kopeck", `{"id":32,"name":"Молоко","quantity":1,"unit":"ml","price":1.005}`, 400},
		{"total_overflow", fmt.Sprintf(`{"id":32,"name":"Молоко","quantity":1,"unit":"ml","price":%.2f}`, maxSaleCents/100.0), 400},
		{"negative_quantity", `{"id":32,"name":"Молоко","quantity":-1,"unit":"ml","price":10}`, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stockRequest(t, r, "POST", testAIPurchasePath, aiPurchaseBody(testSyrupLine+","+tc.line), tc.status, nil)
			assertAIPurchaseRolledBack(t)
		})
	}
}

func TestAIPurchaseRequiresReceiptAndSource(t *testing.T) {
	r := aiPurchaseRouter(t)
	for _, body := range []string{
		aiPurchaseBody(""),
		`{"items":[` + testSyrupLine + `],"purchaseRef":" ","paymentSource":"cash"}`,
		`{"items":[` + testSyrupLine + `],"purchaseRef":"` + testAIPurchaseRef + `","paymentSource":"unknown"}`,
	} {
		stockRequest(t, r, "POST", testAIPurchasePath, body, 400, nil)
		assertAIPurchaseRolledBack(t)
	}
}
