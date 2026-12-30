package main

import (
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func cashTestAPI(t *testing.T) func(method, path, body string, status int, dest any) {
	t.Helper()
	previous := db
	testDB, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	testDB.SetMaxOpenConns(1)
	db = testDB
	t.Cleanup(func() {
		db = previous
		testDB.Close()
	})
	createTables()
	wsExec(t, db, `INSERT INTO users (id, username, password, role, data_account_id)
		VALUES (11,'cashier','','worker',101)`)

	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("authedUserID", 11) })
	r.POST("/open", openCashShift)
	r.GET("/current", getCurrentCashShift)
	r.POST("/move", addCashMovement)
	r.POST("/close", closeCashShift)
	r.GET("/history", listCashShifts)
	r.GET("/sales", getShiftSales)
	r.GET("/movements", getShiftMovements)
	r.GET("/customers", getDebtCustomers)
	r.GET("/debts", getDebts)
	r.POST("/debts/:id/close", closeDebt)
	r.DELETE("/debts/history", clearDebtHistory)
	r.GET("/payments", getDebtPayments)
	r.POST("/payments", createDebtPayment)
	r.DELETE("/payments/:id", deleteDebtPayment)

	return func(method, path, body string, status int, dest any) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		out := httptest.NewRecorder()
		r.ServeHTTP(out, req)
		if out.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, out.Code, status, out.Body)
		}
		if dest != nil {
			if err := json.Unmarshal(out.Body.Bytes(), dest); err != nil {
				t.Fatalf("decode %s: %v", out.Body, err)
			}
		}
	}
}

func TestCashShiftReconciliation(t *testing.T) {
	call := cashTestAPI(t)
	var current struct{ Shift cashShiftView }
	call("POST", "/open", `{"openingCash":-1}`, 400, nil)
	call("POST", "/open", `{"openingCash":100.10}`, 200, &current)
	call("POST", "/open", `{}`, 400, nil)
	stamp := current.Shift.OpenedAt
	wsExec(t, db, `INSERT INTO sales (account_id,payment_type,total,created_at) VALUES
		(101,'cash',10.2,?1), (101,'cash',0.10,?1), (101,'transfer',50,?1), (101,'debt',60,?1),
		(101,'cash',20,'2000-01-01'), (101,'cash',30,'2999-01-01'), (102,'cash',40,?1)`, stamp)
	wsExec(t, db, `INSERT INTO global_expenses (account_id,payment_source,amount,created_at) VALUES
		(101,'cash',5.50,?1), (101,'owner',30,?1), (101,'card',50,?1)`, stamp)
	wsExec(t, db, `INSERT INTO owner_ledger (account_id,kind,amount,created_at) VALUES
		(101,'contribution',15,?1), (101,'reimbursement',5,?1), (101,'withdrawal',1,?1)`, stamp)
	wsExec(t, db, `INSERT INTO debt_payments (account_id,customer_id,method,amount,created_at) VALUES
		(101,1,'cash',5.05,?1), (101,1,'transfer',55,?1)`, stamp)
	call("POST", "/move", `{"type":"in","amount":3.001}`, 400, nil)
	partial := `{"type":"in","amount":3.13,"shiftId":1,"expectedCash":118.95}`
	call("POST", "/move", partial, 200, nil)
	call("POST", "/move", partial, 409, nil)
	call("POST", "/close", `{"shiftId":1,"countedCash":118.95,"expectedCash":118.95}`, 409, nil)
	call("POST", "/move", `{"type":"out","amount":2.21}`, 200, nil)
	call("GET", "/current", "", 200, &current)
	s := current.Shift
	if s.CashSales != 10.30 || s.CashIn != 3.13 || s.CashOut != 2.21 || s.OwnerCash != 9 || s.DebtCash != 5.05 || s.CashExpenses != 5.50 || s.Expected != 119.87 {
		t.Fatalf("shift totals: %+v", s)
	}

	var sales struct{ Sales []Sale }
	call("GET", "/sales", "", 200, &sales)
	if len(sales.Sales) != 4 {
		t.Fatalf("got %d shift sales, want 4", len(sales.Sales))
	}
	call("POST", "/close", `{}`, 400, nil)
	call("POST", "/close", `{"countedCash":-1}`, 400, nil)
	var closed cashShiftView
	call("POST", "/close", `{"countedCash":119.86,"shiftId":1,"expectedCash":119.87}`, 200, &closed)
	if closed.Expected != 119.87 || closed.Difference != -0.01 {
		t.Fatalf("close result: %+v", closed)
	}

	call("POST", "/open", `{"openingCash":119.86}`, 200, nil)
	// Делим обе смены одной секундой независимо от скорости тестовой машины.
	wsExec(t, db, `UPDATE cash_shifts SET opened_at=? WHERE id=2`, stamp)
	call("POST", "/close", `{"countedCash":119.86,"shiftId":1,"expectedCash":119.87}`, 409, nil)
	call("POST", "/move", `{"type":"out","amount":1,"shiftId":1}`, 409, nil)
	call("GET", "/current", "", 200, &current)
	if current.Shift.Expected != 119.86 || current.Shift.CashSales != 0 || current.Shift.CashExpenses != 0 || current.Shift.OwnerCash != 0 || current.Shift.DebtCash != 0 {
		t.Fatalf("reopened shift counted previous transactions: %+v", current.Shift)
	}
	call("GET", "/sales", "", 200, &sales)
	if len(sales.Sales) != 0 {
		t.Fatalf("reopened shift contains %d previous sales", len(sales.Sales))
	}
	wsExec(t, db, `DELETE FROM sales WHERE account_id=101`)
	wsExec(t, db, `INSERT INTO sales(account_id,payment_type,total,created_at) VALUES(101,'cash',0.01,?)`, stamp)
	call("POST", "/close", `{"countedCash":119.87,"shiftId":2}`, 200, &closed)
	if closed.Expected != 119.87 || closed.Difference != 0 {
		t.Fatalf("new sale missing after reopening: %+v", closed)
	}
	var history []cashShiftView
	call("GET", "/history", "", 200, &history)
	if len(history) != 2 || history[1].CashSales != 10.30 || history[1].Difference != -0.01 {
		t.Fatalf("closed shift changed: %+v", history)
	}
}

func TestCashShiftLegacyAndFailedCalculation(t *testing.T) {
	call := cashTestAPI(t)
	wsExec(t, db, `INSERT INTO cash_shifts(account_id, status, opened_at) VALUES (101, 'open','2024-01-01T10:00:00+03:00')`)
	wsExec(t, db, `INSERT INTO sales(account_id,payment_type,total,created_at) VALUES
		(101,'cash',15.11,'2024-01-01T07:01:00Z'),(101,'cash',10,'2024-01-01T06:59:59Z')`)
	if s, ok := loadOpenShift(101); !ok || s.Expected != 15.11 {
		t.Fatalf("legacy shift: %+v", s)
	}
	wsExec(t, db, `DROP TABLE owner_ledger`)
	call("GET", "/current", "", 500, nil)
	call("POST", "/close", `{"countedCash":0}`, 500, nil)
	if wsCount(t, db, `SELECT COUNT(*) FROM cash_shifts WHERE status='open'`) != 1 {
		t.Fatal("calculation failure silently closed the shift")
	}
}

func TestCashEntryBusinessDay(t *testing.T) {
	cashTestAPI(t)
	wsExec(t, db, `INSERT INTO account_settings(account_id,day_start_hour) VALUES(101,22)`)
	old := time.Now().AddDate(0, 0, -3).Format(time.DateOnly)
	stamp, err := cashEntryTime(101, old)
	if err != nil {
		t.Fatal(err)
	}
	var date string
	if err := db.QueryRow(`SELECT date(?, 'localtime', '-22 hours')`, stamp).Scan(&date); err != nil || date != old {
		t.Fatalf("requested %s, stored as %s (%s): %v", old, date, stamp, err)
	}
	now := time.Now()
	today := now.Add(-22 * time.Hour).Format(time.DateOnly)
	stamp, err = cashEntryTime(101, today)
	if err != nil {
		t.Fatal(err)
	}
	real, err := time.Parse(time.RFC3339, stamp)
	if err != nil || real.Before(now.Truncate(time.Second)) || real.After(time.Now()) {
		t.Fatalf("today's timestamp %s is outside the current shift", stamp)
	}
}

func TestShiftMovementDetails(t *testing.T) {
	call := cashTestAPI(t)
	call("POST", "/open", `{"openingCash":300}`, 200, nil)
	call("POST", "/move", `{"type":"in","amount":230.5,"by":"Алия","note":"Размен"}`, 200, nil)
	call("POST", "/move", `{"type":"out","amount":100,"by":"Тимур","note":"В сейф"}`, 200, nil)
	wsExec(t, db, "INSERT INTO cash_movements(account_id,shift_id,type,amount) VALUES (102,1,'in',500),(101,2,'out',250)")
	var result []shiftMovement
	call("GET", "/movements?shiftId=1", "", 200, &result)
	if len(result) != 2 || result[0].Type != "out" || result[0].By != "Тимур" || result[0].Note != "В сейф" || result[1].Amount != 230.5 {
		t.Fatalf("unexpected movement list: %+v", result)
	}
	call("GET", "/movements?shiftId=2", "", 409, nil)
	call("POST", "/close", `{"countedCash":430.5}`, 200, nil)
	call("GET", "/movements?shiftId=1", "", 409, nil)
}
