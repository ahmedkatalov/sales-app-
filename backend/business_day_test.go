package main

import (
	"encoding/json"
	"testing"
	"time"
)

func TestBusinessDaySettingsMigrationAndAccess(t *testing.T) {
	call := cashierSettingsAPI(t)
	const a, b, path = receiptTestA, receiptTestB, "/settings/business-day"
	_, offset := time.Now().Zone()
	check := func(body string, h, m int, opens, closes string) {
		t.Helper()
		var got map[string]any
		if err := json.Unmarshal([]byte(body), &got); err != nil || got["dayStartHour"] != float64(h) ||
			got["dayStartMinute"] != float64(m) || got["utcOffsetMinutes"] != float64(offset/60) ||
			got["opensAt"] != opens || got["closesAt"] != closes {
			t.Fatalf("unexpected settings %s", body)
		}
	}
	// Upgrade a point with an existing reset hour, cashier selection and appearance.
	for _, col := range []string{"day_start_minute", "opens_at", "closes_at"} {
		wsExec(t, db, "ALTER TABLE account_settings DROP COLUMN "+col)
	}
	wsExec(t, db, `INSERT INTO account_settings(account_id,day_start_hour,appearance,cashier_reset_time)
		VALUES(?,9,'night','09:35')`, a)
	createTables()
	check(call(8, a, "GET", path, "", 200), 9, 0, "", "")
	check(call(7, b, "GET", path, "", 200), 0, 0, "", "")
	const night = `{"dayStartHour":6,"dayStartMinute":30,"opensAt":"09:15","closesAt":"02:00"}`
	check(call(10, a, "PUT", path, night, 200), 6, 30, "09:15", "02:00")
	check(call(7, b, "PUT", path, `{"dayStartHour":23,"dayStartMinute":59,"opensAt":"00:00","closesAt":"00:00"}`, 200), 23, 59, "00:00", "00:00")
	call(8, a, "PUT", path, night, 403)
	call(10, b, "PUT", path, night, 403)
	call(8, b, "GET", path, "", 403)
	call(7, a, "PUT", path+"?accountId=4100010", night, 403)
	call(7, a, "GET", path+"?dataAccountId=bad", "", 403)
	call(7, 4200009, "GET", path, "", 403)
	call(7, 4200009, "PUT", path, night, 403)
	call(7, b, "PUT", path, `{"dayStartHour":3,"accountId":4100009}`, 403)
	createTables()
	check(call(8, a, "GET", path, "", 200), 6, 30, "09:15", "02:00")
	check(call(11, b, "GET", path, "", 200), 23, 59, "00:00", "00:00")
	// An old client updates the hour without discarding opening hours.
	check(call(7, a, "PUT", path, `{"dayStartHour":1}`, 200), 1, 0, "09:15", "02:00")
	check(call(7, a, "PUT", path, `{"dayStartHour":0,"dayStartMinute":1,"opensAt":"","closesAt":""}`, 200), 0, 1, "", "")
	if wsCount(t, db, `SELECT COUNT(*) FROM account_settings WHERE account_id=? AND cashier_reset_time='09:35' AND appearance='night'`, a) != 1 {
		t.Fatal("business day update modified unrelated point settings")
	}
}

func TestBusinessDayRejectsInvalidSettingsAtomically(t *testing.T) {
	call := cashierSettingsAPI(t)
	const path = "/settings/business-day"
	before := call(7, receiptTestA, "PUT", path, `{"dayStartHour":2,"dayStartMinute":3,"opensAt":"08:45","closesAt":"22:55"}`, 200)
	for _, body := range []string{
		`{}`, `{"dayStartHour":null}`, `{"dayStartHour":-1}`, `{"dayStartHour":24}`, `{"dayStartHour":"6"}`,
		`{"dayStartHour":6,"dayStartMinute":null}`, `{"dayStartHour":6,"dayStartMinute":-1}`,
		`{"dayStartHour":6,"dayStartMinute":60}`, `{"dayStartHour":6,"dayStartMinute":1.5}`,
		`{"dayStartHour":6,"opensAt":"06:00"}`, `{"dayStartHour":6,"closesAt":""}`,
		`{"dayStartHour":6,"opensAt":null,"closesAt":null}`, `{"dayStartHour":6,"opensAt":"","closesAt":"02:30"}`,
		`{"dayStartHour":6,"opensAt":"6:00","closesAt":"00:00"}`, `{"dayStartHour":6,"opensAt":"07:60","closesAt":"02:00"}`,
		`{"dayStartHour":6,"opensAt":"07:00","closesAt":"24:00"}`, `{"dayStartHour":6,"opensAt":"07:00","closesAt":"02:00:00"}`,
		`{"dayStartHour":6}{}`,
	} {
		call(7, receiptTestA, "PUT", path, body, 400)
	}
	after := call(7, receiptTestA, "GET", path, "", 200)
	var saved, got businessDaySettings
	if json.Unmarshal([]byte(before), &saved) != nil || json.Unmarshal([]byte(after), &got) != nil || got != saved {
		t.Fatalf("a rejected request changed settings %s to %s", before, after)
	}
}

func TestBusinessDayMinuteAcrossReportsAndMonths(t *testing.T) {
	r := setupReceiptTest(t)
	r.PUT("/settings/business-day", setBusinessDaySettings)
	r.GET("/sales", getSales)
	r.GET("/sales/stats", getSalesStats)
	r.GET("/report", getFinanceReport)
	const point = receiptTestA
	if w := receiptTestRequest(r, "PUT", "/settings/business-day", `{"dayStartHour":6,"dayStartMinute":30,"opensAt":"09:00","closesAt":"01:00"}`, 7, point); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	at := func(h, m, s int) time.Time { return time.Date(2026, time.March, 1, h, m, s, 0, time.Local).UTC() }
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for i, ts := range []time.Time{at(0, 0, 0), at(1, 0, 0), at(2, 0, 0), at(6, 29, 59), at(6, 30, 0)} {
		sale := Sale{AccountID: point, PaymentType: "cash", Items: []SaleItem{{Name: "Кофе", Type: "drink", Qty: 1, Price: 100 * float64(i+1), Cost: 25}}}
		if err := recalculateSaleTotals(&sale); err != nil {
			t.Fatal(err)
		}
		if err := saveSaleInTx(tx, &sale, ts.Format(time.RFC3339), nil); err != nil {
			t.Fatal(err)
		}
	}
	if month, err := saleLedgerMonth(tx, receiptTestB, at(0, 0, 0).Format(time.RFC3339)); err != nil || month != "2026-03" {
		t.Fatalf("other point month %q: %v", month, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	get := func(path string, dest any) {
		t.Helper()
		w := receiptTestRequest(r, "GET", path, "", 7, point)
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), dest) != nil {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	for _, tc := range []struct {
		date  string
		now   time.Time
		count int
		total float64
	}{
		{"2026-02-28", at(6, 29, 59), 4, 1000},
		{"2026-03-01", at(6, 30, 0), 1, 500},
	} {
		q := "?from=" + tc.date + "&to=" + tc.date
		var sales []Sale
		var stats struct {
			SalesCount              int
			TotalRevenue, TotalCost float64
		}
		var finance struct {
			PnL struct{ Revenue, Cogs float64 }
		}
		get("/sales"+q, &sales)
		get("/sales/stats"+q, &stats)
		get("/report"+q, &finance)
		var total float64
		for _, s := range sales {
			total += s.Total
		}
		if len(sales) != tc.count || total != tc.total || stats.SalesCount != tc.count || stats.TotalRevenue != tc.total ||
			stats.TotalCost != float64(25*tc.count) || finance.PnL.Revenue != tc.total || finance.PnL.Cogs != stats.TotalCost {
			t.Fatalf("%s: sales %d, total %v, stats %+v finance %+v", tc.date, len(sales), total, stats, finance.PnL)
		}
		facts, _, err := aiReport(point, "Покажи продажи за сегодня", tc.now)
		if err != nil || facts["from"] != tc.date || facts["revenue"] != tc.total {
			t.Fatalf("%s: facts %+v %v", tc.date, facts, err)
		}
		if wsCount(t, db, `SELECT COUNT(*) FROM sales s JOIN sale_items si ON si.sale_id=s.id
			JOIN items i ON si.ledger_item_id=i.id JOIN months m ON i.month_id=m.id
			WHERE s.ledger_month=? AND m.month=s.ledger_month AND i.qty=?`, tc.date[:7], tc.count) != tc.count {
			t.Fatalf("ledger and sales disagree for %s", tc.date)
		}
	}
}

func TestBusinessDayCashEntryAndShift(t *testing.T) {
	r := setupReceiptTest(t)
	r.PUT("/settings/business-day", setBusinessDaySettings)
	r.POST("/cash/shift/open", openCashShift)
	r.GET("/cash/shift/sales", getShiftSales)
	r.POST("/sales", createSale)
	const a = receiptTestA
	call := func(method, path, body string) string {
		t.Helper()
		w := receiptTestRequest(r, method, path, body, 7, a)
		if w.Code != 200 {
			t.Fatalf("%s: %s", path, w.Body)
		}
		return w.Body.String()
	}
	call("POST", "/cash/shift/open", `{"openingCash":0}`)
	call("PUT", "/settings/business-day", `{"dayStartHour":23,"dayStartMinute":59,"opensAt":"06:00","closesAt":"06:01"}`)
	call("POST", "/sales", `{"paymentType":"cash","items":[{"name":"Тест","qty":1,"price":100}]}`)
	var view struct {
		Open  bool
		Scope string
		Sales []Sale
	}
	if json.Unmarshal([]byte(call("GET", "/cash/shift/sales", "")), &view) != nil || !view.Open || view.Scope != "shift" || len(view.Sales) != 1 {
		t.Fatalf("shift should remain open: %+v", view)
	}
	date := time.Now().AddDate(0, 0, -3).Format(time.DateOnly)
	stamp, err := cashEntryTime(a, date)
	if err != nil {
		t.Fatal(err)
	}
	off, err := dayOffset(db, a)
	if err != nil {
		t.Fatal(err)
	}
	var day string
	if err := db.QueryRow("SELECT date(?, 'localtime'"+off+")", stamp).Scan(&day); err != nil || day != date {
		t.Fatalf("backdated %s fell on %q, want %s: %v", stamp, day, date, err)
	}
}

func TestBusinessDayReportReadError(t *testing.T) {
	r := setupReceiptTest(t)
	r.GET("/sales", getSales)
	wsExec(t, db, "ALTER TABLE account_settings DROP COLUMN day_start_minute")
	w := receiptTestRequest(r, "GET", "/sales?from=2026-03-01", "", 7, receiptTestA)
	if w.Code != 500 {
		t.Fatalf("report returned unreliable data: %d %s", w.Code, w.Body)
	}
}
