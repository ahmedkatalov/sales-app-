package main

import (
	"strings"
	"testing"
	"time"
)

func TestAIReportPeriod(t *testing.T) {
	today := time.Date(2024, 3, 5, 0, 0, 0, 0, time.UTC) // Tuesday
	for _, tc := range []struct{ when, from, to string }{
		{"", "2024-03-05", "2024-03-05"},
		{"за сегодня", "2024-03-05", "2024-03-05"},
		{"вчера", "2024-03-04", "2024-03-04"},
		{"позавчера", "2024-03-03", "2024-03-03"},
		{"за неделю", "2024-02-28", "2024-03-05"},
		{"за последние 7 дней", "2024-02-28", "2024-03-05"},
		{"на этой неделе", "2024-03-04", "2024-03-05"},
		{"за прошлую неделю", "2024-02-26", "2024-03-03"},
		{"за месяц", "2024-03-01", "2024-03-05"},
		{"за прошлый месяц", "2024-02-01", "2024-02-29"},
		{"с начала года", "2024-01-01", "2024-03-05"},
		{"за прошлый год", "2023-01-01", "2023-12-31"},
		{"за все время", "", ""},
		{"за 2024-02-29", "2024-02-29", "2024-02-29"},
		{"с 1.02.2024 по 29.02.2024", "2024-02-01", "2024-02-29"},
		{"с 29.02.2024", "2024-02-29", "2024-03-05"},
	} {
		got, subject, ok := reportPeriod("продажи "+tc.when, today)
		if !ok || subject != "продажи" || got.from != tc.from || got.to != tc.to {
			t.Errorf("%s -> %+v, %q, ok=%t", tc.when, got, subject, ok)
		}
	}
	for _, bad := range []string{"за 31.02.2024", "с 20.02.2024 по 19.02.2024", "за 0 дней"} {
		if _, _, ok := reportPeriod("продажи "+bad, today); ok {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestAIReportFullBusinessDay(t *testing.T) {
	req := financeFixture(t) // One connection, business day starts at 06:00.
	now := time.Date(2025, 3, 1, 2, 0, 0, 0, time.Local)
	night := now.Format(time.RFC3339)
	yesterday := now.AddDate(0, 0, -1).Format(time.RFC3339)
	wsExec(t, db, `INSERT INTO sales(id,account_id,payment_type,total,created_at) VALUES
		(1,101,'cash',90,?1),(2,101,'transfer',250,?1),(3,101,'debt',50,?1),
		(4,101,'cash',88,?2),(5,102,'transfer',1000,?1)`, night, yesterday)
	wsExec(t, db, `INSERT INTO sale_items(sale_id,name,qty,cost,total,is_extra) VALUES
		(1,'Чай',2,15,80,0),(1,'Добавка',10,0.8,20,1),(2,'Пирог',1,100,250,0),
		(3,'Чай',1,15,50,0),(4,'Вчера',10,30,88,0),(5,'Чужая точка',100,30,1000,0)`)
	// Neither the receipt count nor the expense total may be sampled.
	for i := 0; i < 22; i++ {
		wsExec(t, db, `INSERT INTO sales(account_id,payment_type,total,created_at) VALUES(101,'cash',10,?)`, night)
	}
	for i := 0; i < 35; i++ {
		wsExec(t, db, `INSERT INTO global_expenses(account_id,type,payment_source,amount,created_at) VALUES(101,'Аренда','cash',1,?)`, night)
	}
	wsExec(t, db, `INSERT INTO pending_sales(account_id,total,created_at) VALUES (101,5000,?)`, night)
	wsExec(t, db, `INSERT INTO debt_payments(account_id,customer_id,method,amount,created_at) VALUES(101,1,'cash',35,?)`, night)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,purchase_ref) VALUES(101,'abc'),(102,'foreign')`)
	wsExec(t, db, `INSERT INTO global_expenses(account_id,type,payment_source,amount,created_at,purchase_ref) VALUES
		(101,'Уборка','owner',11.55,?1,'foreign'),(101,'Продукты','card',200,?1,'abc'),(102,'Чужая точка','cash',500,?1,'')`, night)

	check := func(question string, want ...string) map[string]any {
		t.Helper()
		facts, answer, err := aiReport(101, question, now)
		if err != nil || answer == "" || strings.Contains(answer, "Чужая точка") {
			t.Fatalf("%s: %v %q", question, err, answer)
		}
		for _, s := range want {
			if !strings.Contains(answer, s) {
				t.Errorf("%s: missing %q in %q", question, s, answer)
			}
		}
		return facts
	}
	facts := check("Покажи продажи за сегодня", "28.02.2025", "610 ₽", "Чеков 25", "24,40 ₽", "В долг 50 ₽")
	pnl := req("GET", "/report?from=2025-02-28&to=2025-02-28", "", 200)["pnl"].(map[string]any)
	for key, field := range map[string]string{
		"revenue": "revenue", "cash": "revenueCash", "transfer": "revenueCard", "debt": "revenueDebt",
		"cost": "cogs", "expenses": "expenses", "netProfit": "netProfit", "grossProfit": "grossProfit",
	} {
		if facts[key] != pnl[field] {
			t.Errorf("%s got %v, finance %v", key, facts[key], pnl[field])
		}
	}
	check("выручка сегодня", "610 ₽")
	check("сколько выручили за день?", "610 ₽")
	check("сколько наторговали за сегодня?", "610 ₽")
	check("сколько чеков было сегодня?", "Чеков 25")
	check("сколько продали чай сегодня?", "Чай", "122 ₽")
	check("сколько «Чай» продали сегодня?", "Чай", "122 ₽")
	check("сколько продали вчера?", "27.02.2025", "88 ₽")
	check("какие расходы за месяц", "246,55 ₽", "Аренда", "Уборка", "200 ₽")
	check("какая чистая прибыль", "410,45 ₽")
	check("топ продаж за неделю", "Вчера", "Пирог", "Чай")
	qtyTop := check("ТОП-1 товаров за сегодня", "Чай", "122 ₽")["topProducts"].([]productSales)
	if len(qtyTop) != 1 || qtyTop[0].Qty != 3 || qtyTop[0].Revenue != 122 {
		t.Fatalf("quantity ranking should skip extras, allocate discounts and filter by point and date: %+v", qtyTop)
	}
	check("топ 1 товаров по выручке", "Пирог", "250 ₽")
	check("выручка за 2021-01-02", "0 ₽", "Чеков 0")
}

func TestAIReportScope(t *testing.T) {
	for _, q := range []string{"создай расход на такси", "запиши расходы за месяц", "добавь молоко", "выдай чек", "что на складе", "кто должен?", "привет"} {
		facts, answer, err := aiReport(101, q, time.Now())
		if err != nil || facts != nil || answer != "" {
			t.Fatalf("%s: %v %s %v", q, facts, answer, err)
		}
	}
	financeFixture(t)
	for _, q := range []string{"почему упала выручка сегодня", "сколько продали латте", "покажи продажи сотрудника"} {
		facts, answer, err := aiReport(101, q, time.Now())
		if err != nil || facts == nil || answer != "" {
			t.Fatalf("%s: %v %s %v", q, facts, answer, err)
		}
	}
	wsExec(t, db, `DROP TABLE sales`)
	if facts, answer, err := aiReport(101, "выручка", time.Now()); err == nil || facts != nil || answer != "" {
		t.Fatalf("read error presented as real numbers: %v %s %v", facts, answer, err)
	}
}

func TestAIReportCompare(t *testing.T) {
	financeFixture(t)
	now := time.Date(2025, 3, 5, 12, 0, 0, 0, time.Local)
	for daysBack, sum := range map[int]float64{0: 250, 1: 110, 6: 50} {
		stamp := now.AddDate(0, 0, -daysBack).Format(time.RFC3339)
		wsExec(t, db, `INSERT INTO sales(account_id,payment_type,total,created_at) VALUES (101,'cash',?,?)`, sum, stamp)
	}
	for _, tc := range []struct {
		q             string
		from, other   string
		first, second float64
	}{
		{"сравни выручку сегодня и вчера", "2025-03-05", "2025-03-04", 250, 110},
		{"сравни выручку за эту неделю с прошлой неделей", "2025-03-03", "2025-02-24", 360, 50},
		{"сравни выручку за этот месяц с прошлым месяцем", "2025-03-01", "2025-02-01", 360, 50},
		{"сравни выручку за эту неделю с прошлой", "2025-03-03", "2025-02-24", 360, 50},
		{"сравни продажи за эту и прошлую неделю", "2025-03-03", "2025-02-24", 360, 50},
		{"чистая прибыль за этот месяц и прошлый месяц", "2025-03-01", "2025-02-01", 360, 50},
		{"сравни расходы за этот и прошлый месяц", "2025-03-01", "2025-02-01", 360, 50},
		{"сравни продажи за этот месяц с прошлым", "2025-03-01", "2025-02-01", 360, 50},
		{"почему упала прибыль сегодня по сравнению со вчера", "2025-03-05", "2025-03-04", 250, 110},
	} {
		facts, answer, err := aiReport(101, tc.q, now)
		b, ok := facts["comparison"].(map[string]any)
		if err != nil || !ok || facts["from"] != tc.from || b["from"] != tc.other || facts["revenue"] != tc.first || b["revenue"] != tc.second || (answer == "") != strings.HasPrefix(tc.q, "почему") {
			t.Errorf("%s: %v %q %v", tc.q, facts, answer, err)
		}
	}
}

func TestAIReportItemPastTopFive(t *testing.T) {
	financeFixture(t)
	now := time.Date(2026, 6, 1, 21, 0, 0, 0, time.Local)
	wsExec(t, db, `INSERT INTO sales(id,account_id,payment_type,total,created_at) VALUES (9,101,'cash',900,?)`, now.Format(time.RFC3339))
	wsExec(t, db, `INSERT INTO sale_items(sale_id,name,qty,total) VALUES
		(9,'А',10,100),(9,'Б',10,100),(9,'В',10,100),(9,'Г',10,100),(9,'Д',10,100),
		(9,'Латте 350 мл',1,200),(9,'Айс латте',2,300)`)
	facts, answer, err := aiReport(101, "Сколько латте продали за неделю?", now)
	if err != nil || !strings.Contains(answer, "Латте 350 мл") || !strings.Contains(answer, "Айс латте") {
		t.Fatalf("%v %q %v", facts, answer, err)
	}
	hits := facts["productNameMatches"].([]productSales)
	if len(hits) != 2 || hits[0].Revenue != 270 || hits[1].Revenue != 180 {
		t.Fatalf("unexpected product matches: %+v", hits)
	}
}
