package main

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestCashMovementRetry(t *testing.T) {
	call := cashTestAPI(t)
	wsExec(t, db, `INSERT INTO employees(id,account_id,user_id,name) VALUES (7,101,11,'Алина'),(8,101,0,'Алина')`)
	call("POST", "/open", `{"openingCash":100}`, 200, nil)
	const body = `{"clientRef":"out-1","shiftId":1,"expectedCash":100,"type":"out","amount":110.01,"note":" Размен ","employeeId":7,"by":"Чужой"}`
	var current struct {
		Open  bool
		Shift cashShiftView
	}
	call("POST", "/move", body, 200, &current)
	if current.Shift.Expected != -10.01 {
		t.Fatal(current)
	}

	// Другое движение успело попасть в кассу между записью и повтором.
	call("POST", "/move", `{"clientRef":"in-2","type":"in","amount":25.34,"expectedCash":-10.01}`, 200, nil)
	wsExec(t, db, "UPDATE employees SET name='Алиса' WHERE id=7")
	call("POST", "/move", body, 200, &current)
	if !current.Open || current.Shift.ID != 1 || current.Shift.Expected != 15.33 ||
		current.Shift.CashOut != 110.01 || current.Shift.CashIn != 25.34 {
		t.Fatalf("replayed stale balance or duplicated movement: %+v", current)
	}
	for from, to := range map[string]string{
		`"out"`: `"in"`, "110.01": "110.02", "Размен": "Поставка", `"employeeId":7`: `"employeeId":8`,
	} {
		var conflict struct{ Code string }
		call("POST", "/move", strings.Replace(body, from, to, 1), 409, &conflict)
		if conflict.Code != "movement_changed" {
			t.Fatalf("wrong conflict for %q: %+v", from, conflict)
		}
	}
	// Свежий ключ не отменяет проверку остатка.
	call("POST", "/move", strings.Replace(body, "out-1", "out-2", 1), 409, nil)
	call("POST", "/move", strings.Replace(body, "out-1", strings.Repeat("x", 129), 1), 400, nil)
	call("POST", "/close", `{"shiftId":1,"countedCash":15.33,"expectedCash":15.33}`, 200, nil)
	call("POST", "/move", body, 409, nil)
	call("POST", "/open", `{"openingCash":100}`, 200, nil)
	call("POST", "/move", body, 409, nil)
	call("POST", "/move", strings.Replace(body, `"shiftId":1`, `"shiftId":2`, 1), 409, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM cash_movements") != 2 ||
		wsCount(t, db, `SELECT COUNT(*) FROM cash_movements WHERE employee_id=7 AND created_by='Алина' AND note='Размен'`) != 1 {
		t.Fatal("retry changed journal")
	}
}

func TestCashMovementRetryMigrationAndLegacy(t *testing.T) {
	call := cashTestAPI(t)
	call("POST", "/open", `{"openingCash":0}`, 200, nil)
	// Старая схема с реальными строками, имитируем обновление и ещё один запуск.
	wsExec(t, db, `DROP TABLE cash_movements`)
	wsExec(t, db, `CREATE TABLE cash_movements(id INTEGER PRIMARY KEY, account_id INTEGER, shift_id INTEGER, type TEXT, amount REAL, note TEXT, created_by TEXT, created_at TEXT)`)
	wsExec(t, db, `INSERT INTO cash_movements(account_id,shift_id,type,amount) VALUES (101,1,'in',10),(101,1,'in',20)`)
	createTables()
	createTables()
	wsExec(t, db, `INSERT INTO cash_movements(account_id,shift_id,type,amount,client_ref) VALUES (102,2,'out',99,'in-1')`)
	const body = `{"clientRef":"in-1","type":"in","amount":5,"by":"Алина"}`
	call("POST", "/move", body, 200, nil)
	call("POST", "/move", body, 200, nil)
	call("POST", "/move", strings.Replace(body, "Алина", "Иван", 1), 409, nil)
	var current struct{ Shift cashShiftView }
	for i := 0; i < 2; i++ {
		call("POST", "/move", `{"type":"in","amount":5,"by":"Алина"}`, 200, &current)
	}
	if current.Shift.Expected != 45 || wsCount(t, db, "SELECT COUNT(*) FROM cash_movements WHERE client_ref=''") != 4 {
		t.Fatalf("legacy amounts or point scope changed: %+v", current)
	}
	if _, err := db.Exec(`INSERT INTO cash_movements(account_id,client_ref) VALUES (101,'in-1')`); err == nil {
		t.Fatal("duplicate key allowed in same point")
	}
}

func TestCashMovementConcurrentRetry(t *testing.T) {
	call := cashTestAPI(t)
	call("POST", "/open", `{"openingCash":100}`, 200, nil)
	r := gin.New()
	r.POST("/move", func(c *gin.Context) { c.Set("authedUserID", 11); addCashMovement(c) })
	results := make(chan int, 2)
	for i := 0; i < 2; i++ {
		go func() {
			body := `{"clientRef":"in-1","shiftId":1,"type":"in","amount":50,"expectedCash":100}`
			out := httptest.NewRecorder()
			r.ServeHTTP(out, httptest.NewRequest("POST", "/move", strings.NewReader(body)))
			results <- out.Code
		}()
	}
	if a, b := <-results, <-results; a != 200 || b != 200 || wsCount(t, db, "SELECT COUNT(*) FROM cash_movements") != 1 {
		t.Fatalf("concurrent retry: %d and %d", a, b)
	}
}
