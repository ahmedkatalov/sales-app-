package main

import (
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestCashDayBoundary(t *testing.T) {
	call := cashTestAPI(t)
	// Позднее закрытие кофейни и ранний сброс профиля не заканчивают смену.
	wsExec(t, db, `INSERT INTO account_settings(account_id,day_start_hour,day_start_minute,opens_at,closes_at,cashier_reset_time)
		VALUES (101,7,15,'08:00','01:00','07:00'),(102,10,0,'','','08:00')`)
	boundary := time.Date(2027, 1, 1, 7, 15, 0, 0, time.Local)
	opened := boundary.Add(-23 * time.Hour).Format(time.RFC3339)
	last := boundary.Add(-time.Second)
	before, after := last.UTC().Format(time.RFC3339), boundary.Format(time.RFC3339)
	wsExec(t, db, `INSERT INTO cash_shifts(id,account_id,opened_at,opening_cash,note)
		VALUES (1,101,?1,100,'Утренний размен'),(2,102,?2,400,'')`, opened, before)
	wsExec(t, db, `INSERT INTO sales(account_id,payment_type,total,created_at)
		VALUES (101,'cash',20.25,?1),(101,'cash',1000,?2),(102,'cash',20,?1)`, before, after)
	wsExec(t, db, `INSERT INTO global_expenses(account_id,payment_source,amount,created_at)
		VALUES (101,'cash',5,?1),(101,'cash',1000,?2)`, before, after)
	wsExec(t, db, `INSERT INTO owner_ledger(account_id,kind,amount,created_at)
		VALUES (101,'contribution',2,?1),(101,'contribution',1000,?2)`, before, after)
	wsExec(t, db, `INSERT INTO debt_payments(account_id,customer_id,method,amount,created_at)
		VALUES (101,1,'cash',4,?1),(101,1,'cash',1000,?2)`, before, after)
	wsExec(t, db, `INSERT INTO cash_movements(account_id,shift_id,type,amount,created_at)
		VALUES (101,1,'in',3,?1),(101,1,'out',1,?1),(101,1,'in',1000,?2)`, before, after)

	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for _, tc := range []struct {
		point, shift int
		now          time.Time
		want         error
	}{
		{101, 1, last, nil}, {101, 0, last, nil}, {101, 2, last, errCashShiftRequired},
		{101, 1, boundary, errCashShiftRequired}, {101, 0, boundary, errCashShiftRequired},
		{102, 2, boundary, nil}, {103, 0, boundary, errCashShiftRequired},
	} {
		if err := requireCurrentCashShift(tx, tc.point, tc.shift, tc.now); !errors.Is(err, tc.want) {
			t.Fatalf("check %+v: %v", tc, err)
		}
	}
	d, err := advanceCashDay(tx, 101, last)
	if err != nil || d.shiftID != 1 || d.date() != "2026-12-31" {
		t.Fatalf("second before reset: %+v %v", d, err)
	}
	d, err = advanceCashDay(tx, 101, boundary)
	if err != nil || d.shiftID != 0 || d.date() != "2027-01-01" {
		t.Fatalf("reset: %+v %v", d, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var history []map[string]any
	call("GET", "/history", "", 200, &history)
	if len(history) != 1 {
		t.Fatal(history)
	}
	s := history[0]
	if s["closedAt"] != after || s["status"] != "closed" || s["autoClosed"] != true || s["note"] != "Утренний размен" ||
		s["cashSales"] != 20.25 || s["cashIn"] != 3.0 || s["cashOut"] != 1.0 || s["cashExpenses"] != 5.0 || s["debtCash"] != 4.0 || s["ownerCash"] != 2.0 || s["expectedCash"] != 123.25 {
		t.Fatalf("incorrect history: %+v", s)
	}
	for _, key := range []string{"countedCash", "difference"} {
		if v, ok := s[key]; !ok || v != nil {
			t.Fatalf("%s must be null: %+v", key, s)
		}
	}
	if wsCount(t, db, "SELECT count(*) FROM cash_movements WHERE shift_id=1") != 3 || wsCount(t, db, "SELECT count(*) FROM cash_shifts WHERE account_id=102 AND status='open'") != 1 {
		t.Fatal("rollover changed movements or another point")
	}
}

func TestCashDayFirstRequestAfterGap(t *testing.T) {
	call := cashTestAPI(t)
	wsExec(t, db, `INSERT INTO account_settings(account_id,day_start_hour,day_start_minute) VALUES(101,6,40)`)
	now := time.Now()
	date := businessDaySettings{DayStartHour: 6, DayStartMinute: 40}.date(now)
	boundary := time.Date(date.Year(), date.Month(), date.Day()-3, 6, 40, 0, 0, time.Local)
	wsExec(t, db, `INSERT INTO sales(account_id,payment_type,total,created_at) VALUES(101,'cash',5,?)`, now.Format(time.RFC3339))
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/current", "", 200},
		{"GET", "/sales", "", 200},
		{"POST", "/move", `{"type":"in","amount":5}`, 409},
		{"POST", "/close", `{"countedCash":500}`, 409},
		{"GET", "/history", "", 200},
		{"POST", "/open", `{"openingCash":0}`, 200},
	} {
		wsExec(t, db, `INSERT INTO cash_shifts(account_id,opened_at,opening_cash) VALUES(101,?,100)`, boundary.Add(-time.Hour).Format(time.RFC3339))
		var result struct {
			Open                bool
			BusinessDate, Scope string
			Sales               []Sale
		}
		if tc.path == "/history" {
			call(tc.method, tc.path, tc.body, tc.status, nil)
		} else {
			call(tc.method, tc.path, tc.body, tc.status, &result)
			if result.Open != (tc.path == "/open") || result.BusinessDate != date.Format(time.DateOnly) {
				t.Fatalf("%s: %+v", tc.path, result)
			}
			if tc.path == "/sales" && (result.Scope != "today" || len(result.Sales) != 1) {
				t.Fatalf("wrong receipt scope: %+v", result)
			}
		}
		if wsCount(t, db, `SELECT COUNT(*) FROM cash_shifts WHERE status='closed' AND closed_at=? AND expected_cash=100 AND counted_cash IS NULL AND difference IS NULL`, boundary.Format(time.RFC3339)) != 1 {
			t.Fatalf("%s did not archive the previous shift at the first reset", tc.path)
		}
		wsExec(t, db, "DELETE FROM cash_shifts")
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM cash_movements") != 0 {
		t.Fatal("movement entered an expired shift")
	}
}

func TestCashDayOpeningAndCashier(t *testing.T) {
	call := cashTestAPI(t)
	wsExec(t, db, `INSERT INTO employees(id,account_id,user_id,name) VALUES (7,101,11,'Алина'),(8,101,0,'Михаил'),(9,102,0,'Чужой'),(10,101,12,'Другой логин')`)
	call("GET", "/current?accountId=102", "", 403, nil)
	call("POST", "/open?accountId=102", `{"openingCash":5}`, 403, nil)
	for _, body := range []string{`{}`, `{"openingCash":null}`, `{"openingCash":0.001}`, `{"openingCash":-1}`} {
		call("POST", "/open", body, 400, nil)
	}
	call("POST", "/open", `{"openingCash":0,"businessDate":"2000-01-01"}`, 409, nil)
	for _, id := range []int{0, 9, 10} {
		call("POST", "/open", fmt.Sprintf(`{"openingCash":0,"employeeId":%d}`, id), 409, nil)
	}
	var current struct {
		BusinessDate string
		Shift        cashShiftView
	}
	call("GET", "/current", "", 200, &current)
	if _, err := time.Parse(time.DateOnly, current.BusinessDate); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"openingCash":0,"businessDate":"%s","employeeId":7,"employeeName":"Чужой","openedBy":"Чужой"}`, current.BusinessDate)
	call("POST", "/open", body, 200, &current)
	if current.Shift.OpenedBy != "Алина" || current.Shift.ID != 1 || current.Shift.OpeningCash != 0 {
		t.Fatal(current)
	}
	call("POST", "/move", `{"type":"in","amount":15,"employeeId":9}`, 409, nil)
	call("POST", "/move", `{"type":"in","amount":15,"employeeId":8,"by":"Чужой"}`, 200, nil)
	call("POST", "/close", `{"countedCash":15,"employeeId":10}`, 409, nil)
	call("POST", "/close", `{"countedCash":15,"employeeId":7,"closedBy":"Чужой"}`, 200, nil)
	var history []map[string]any
	call("GET", "/history", "", 200, &history)
	if len(history) != 1 || history[0]["autoClosed"] != false || history[0]["countedCash"] != 15.0 || history[0]["difference"] != 0.0 ||
		history[0]["closedBy"] != "Алина" || wsCount(t, db, `SELECT COUNT(*) FROM cash_movements WHERE created_by='Михаил'`) != 1 {
		t.Fatalf("manual close: %+v", history)
	}
}

func TestCashDayConcurrentOpen(t *testing.T) {
	cashTestAPI(t)
	wsExec(t, db, `INSERT INTO cash_shifts(account_id,opening_cash,opened_at) VALUES(101,300,datetime('now','-2 days'))`)
	r := gin.New()
	r.POST("/open", func(c *gin.Context) { c.Set("authedUserID", 11); openCashShift(c) })
	results := make(chan int, 2)
	for _, body := range []string{`{"openingCash":11}`, `{"openingCash":22}`} {
		go func(body string) {
			out := httptest.NewRecorder()
			r.ServeHTTP(out, httptest.NewRequest("POST", "/open", strings.NewReader(body)))
			results <- out.Code
		}(body)
	}
	a, b := <-results, <-results
	if !(a == 200 && b == 409 || b == 200 && a == 409) ||
		wsCount(t, db, `SELECT COUNT(*) FROM cash_shifts WHERE status='open' AND opening_cash IN (11,22)`) != 1 ||
		wsCount(t, db, `SELECT COUNT(*) FROM cash_shifts WHERE status='closed' AND expected_cash=300`) != 1 {
		t.Fatalf("concurrent opening: %d and %d", a, b)
	}
}
