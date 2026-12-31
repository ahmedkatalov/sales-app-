package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestAILocalCashiersPaymentsAndSummary(t *testing.T) {
	financeFixture(t)
	wsExec(t, db, "UPDATE account_settings SET day_start_hour=6,day_start_minute=30 WHERE account_id=101")
	now := time.Date(2027, 3, 1, 6, 29, 0, 0, time.Local)
	wsExec(t, db, `INSERT INTO sales(account_id,employee_id,employee_name,total,payment_type,created_at,voided_at) VALUES
		(101,7,'Старое имя',20.01,'cash',?1,''),
		(101,7,'Алина',30.02,'transfer',?1,''),
		(101,8,'Борис',15,'debt',?1,''),
		(101,0,'',5,'cash',?1,''),
		(101,8,'Отмена',900,'cash',?1,?1),
		(102,7,'Чужая точка',950,'cash',?1,''),
		(101,9,'Новая дата',800,'cash',?2,'')`, now.Format(time.RFC3339), now.Add(time.Minute).Format(time.RFC3339))
	wsExec(t, db, `INSERT INTO global_expenses(account_id,amount,payment_source,created_at) VALUES(101,10,'cash',?)`, now.Format(time.RFC3339))
	for question, parts := range map[string][]string{
		"Кто сколько продал сегодня?":             {"Алина · №7 · 50,03 ₽ · чеков 2", "Борис · №8 · 15 ₽", "Без продавца · 5 ₽"},
		"Выручка за сегодняшний день по кассирам": {"Алина", "Борис"},
		"Сколько чеков пробил каждый кассир?":     {"чеков 2", "чеков 1"},
		"Продажи по типам оплаты":                 {"25,01 ₽", "30,02 ₽", "15 ₽"},
		"Сколько продали наличными?":              {"Наличные **25,01 ₽**"},
		"Выручка, расходы и прибыль":              {"70,03 ₽", "Расходы 10 ₽", "Чистая прибыль **60,03 ₽**"},
		"Сколько чеков пробили за месяц?":         {"Чеков 4"},
	} {
		facts, answer, err := aiReport(101, question, now)
		if err != nil || facts["revenue"] != 70.03 || facts["salesCount"] != 4 ||
			!strings.Contains(answer, "28.02.2027") || containsAnyKw(answer, "Старое имя", "Отмена", "Чужая точка", "Новая дата") {
			t.Errorf("%s => %v, %q, %v", question, facts, answer, err)
		}
		for _, part := range parts {
			if !strings.Contains(answer, part) {
				t.Errorf("%s missing %s: %q", question, part, answer)
			}
		}
	}
	for _, q := range []string{"Почему падает выручка по кассирам?", "Продажи по кассирам и остаток молока", "Выручка вчера и расходы сегодня", "Продажи по сотрудникам в филиале Центральный", "Продажи по кассирам за смену"} {
		if _, answer, err := aiReport(101, q, now); err != nil || answer != "" {
			t.Errorf("%s should not get a generic total, got %q %v", q, answer, err)
		}
	}
}

func TestAILocalReportHistory(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `INSERT INTO sales(account_id,total,payment_type,created_at) VALUES(101,333.33,'cash','2025-03-12 12:00:00')`)
	h := []aiWarehouseAskMessage{{"user", "Выручка за 12.03.2025?"}, {"assistant", "Модель ошиблась, 999 ₽"}}
	for _, question := range []string{"А наличными?", "А прибыль?", "А по кассирам?"} {
		got := operatorAsk(t, r, question, h...)
		if got.Source != "local" || !strings.Contains(got.Answer, "333,33 ₽") || !strings.Contains(got.Answer, "12.03.2025") || strings.Contains(got.Answer, "999") {
			t.Errorf("%q => %+v", question, got)
		}
	}
	if got := operatorAsk(t, r, "А прибыль за 13.03.2025?", h...); got.Source != "local" || !strings.Contains(got.Answer, "13.03.2025") || strings.Contains(got.Answer, "333,33 ₽") {
		t.Error(got)
	}
	follow := []aiWarehouseAskMessage{{"user", "Выручка за неделю?"}, {"assistant", "Ответ"}, {"user", "А за 12.03.2025?"}, {"assistant", "Ответ"}}
	if got := operatorAsk(t, r, "А прибыль?", follow...); got.Source != "local" || !strings.Contains(got.Answer, "333,33 ₽") {
		t.Error(got)
	}
	for _, prior := range []string{"Сравни выручку сегодня и вчера", "Выручка сотрудника Артёма за неделю", "Сколько латте продали вчера"} {
		h[0].Text = prior
		d := assistantData{access: assistantAccess{manager: true, account: 101}, facts: map[string]any{}}
		if direct, err := d.prepare("а прибыль", h); err != nil || direct != "" {
			t.Errorf("%q produced %q %v", prior, direct, err)
		}
	}
}

func TestAILocalInventoryAndShiftAreReadOnly(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `INSERT INTO warehouse_items(account_id,name,quantity,unit) VALUES (101,'Какао',-3,'g'),(101,'Корица',0,'g')`)
	wsExec(t, db, `INSERT INTO cash_shifts(account_id,status,opened_at,closed_at,expected_cash,counted_cash,difference) VALUES
		(101,'closed','2026-03-10 10:00:00','2026-03-10 12:00:00',100,90,-10),
		(102,'closed','2026-03-10 13:00:00','2026-03-10 18:00:00',900,900,0),
		(101,'open',datetime('now','-2 days'),'',0,0,0)`)
	for q, want := range map[string]string{
		"Сколько товаров в меню?":                             "**2**",
		"Сколько позиций на складе?":                          "**5**",
		"Что закончилось?":                                    "Корица",
		"Что в минусе на складе?":                             "Какао",
		"Подскажи, пожалуйста, сколько сейчас денег в кассе?": "нет открытой смены",
		"Покажи последнюю закрытую смену":                     "Недостача 10 ₽",
	} {
		got := operatorAsk(t, r, q)
		if got.Source != "local" || !strings.Contains(got.Answer, want) || containsAnyKw(got.Answer, "900 ₽", "Чужое", "Скрытое", "Удалённое") || strings.Contains(q, "в минусе") && strings.Contains(got.Answer, "Корица") {
			t.Errorf("%q => %+v", q, got)
		}
	}
	wsExec(t, db, `UPDATE cash_shifts SET counted_cash=NULL, difference=NULL WHERE account_id=101 AND status='closed'`)
	if got := operatorAsk(t, r, "Последняя закрытая смена"); !strings.Contains(got.Answer, "расхождение неизвестно") {
		t.Error(got)
	}
	if wsCount(t, db, `SELECT COUNT(*) FROM cash_shifts WHERE account_id=101 AND status='open'`) != 1 {
		t.Fatal("reading closed a shift")
	}
}

func TestAIBusinessDataMinimizationAndAccess(t *testing.T) {
	operatorRouter(t)
	wsExec(t, db, `INSERT INTO debt_customers(id,account_id,name) VALUES (10,101,'Артём'),(11,101,'Вера')`)
	wsExec(t, db, `INSERT INTO debts(account_id,customer_id,amount) VALUES (101,10,700),(101,11,220)`)
	manager := assistantAccess{manager: true, account: 101}
	limited := assistantAccess{account: 101, pages: map[string]bool{"/ai-warehouse": true}}
	for _, q := range []string{"продажи по кассирам", "сколько в кассе", "сколько позиций на складе", "сколько товаров в меню", "кому должны"} {
		d := assistantData{access: limited, facts: map[string]any{}}
		if direct, err := d.prepare(q, nil); err != nil || direct != "" || len(d.facts) > 0 {
			t.Errorf("restricted data for %q: %v %q %v", q, d.facts, direct, err)
		}
	}
	for _, q := range []string{"потратил 200 на такси", "запиши в расходы 250 за доставку", "расход 350 ₽ на такси", "купил молоко 4 л за 320", "почему на складе мало молока", "почему у кассира упали продажи товаров", "почему растут долги"} {
		d := assistantData{access: manager, facts: map[string]any{}}
		direct, err := d.prepare(q, nil)
		raw, _ := json.Marshal(d.facts)
		if err != nil || direct != "" || containsAnyKw(string(raw), "unitCost", "packagingQuantity", "Латте", "openShift", "Артём", "Вера") {
			t.Errorf("%q unexpected direct answer or unrelated data: %q %s %v", q, direct, raw, err)
		}
		if strings.Contains(q, "молок") && (len(d.stock) == 0 || !strings.Contains(string(raw), "Молоко")) {
			t.Errorf("stock needed for %q: %s", q, raw)
		}
		if strings.Contains(q, "долги") && !strings.Contains(string(raw), `"dueAfterPayments":920`) {
			t.Errorf("missing debt total: %s", raw)
		}
	}
}
