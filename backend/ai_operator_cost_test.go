package main

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestAssistantLocalExpenseAndPurchaseOrder(t *testing.T) {
	r := operatorRouter(t)
	for _, tc := range []struct {
		text, name, source string
		amount             float64
	}{
		{"Расход 350 ₽ на такси", "Такси", "", 350},
		{"Запиши в расходы 250 за доставку", "Доставка", "", 250},
		{"Потратил 200 на такси из кассы", "Такси", "cash", 200},
		{"Запиши расход на такси 1 350,25 ₽ с карты", "Такси", "card", 1350.25},
		{"Внеси в расходы 2,5 тыс на аренду с личной карты", "Аренда", "owner", 2500},
	} {
		x := operatorAsk(t, r, tc.text)
		if e := x.Expense; x.Source != "local" || x.Intent != "expense" || e == nil || e.Name != tc.name || e.PaymentSource != tc.source || e.Amount != tc.amount {
			t.Errorf("%s => %+v, %+v", tc.text, x, e)
		}
	}
	x := operatorAsk(t, r, "Купил молоко 4 л за 320 с карты")
	if x.Source != "local" || x.Intent != "purchase" || x.PaymentSource != "card" || len(x.Items) != 1 || x.Items[0].MatchedItemID != 32 || x.Items[0].PurchaseQuantity != 4 || x.Items[0].PurchaseUnit != "l" || x.Items[0].Price != 320 || len(x.Items[0].Questions) != 0 {
		t.Fatal(x)
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM global_expenses") != 0 {
		t.Fatal("draft created a payment")
	}
}

func TestAssistantLocalDraftRejectsAmbiguousCommands(t *testing.T) {
	d := assistantData{}
	for _, q := range []string{"расход 200 на такси или бензин", "расход 200 на такси с карты наличными", "расход 200 на такси и кофе", "потратил 200 на такси вчера", "запиши расход 250 на такси потом пополни кассу", "спиши 1 л молока с карты", "расход 100 на такси не записывай", "купил молоко 4 л по 320"} {
		if _, ok := d.shortcut(q); ok {
			t.Errorf("should defer %q", q)
		}
	}
}

func TestAssistantModelContextPreservesCorrectionsAndRoles(t *testing.T) {
	h := []aiWarehouseAskMessage{{"user", "Измени цену латте"}, {"assistant", "Уточните размер"}, {"user", "350 мл"}, {"assistant", "Черновик"}}
	for _, tc := range []struct {
		text              string
		pending, readOnly bool
	}{
		{"установи цену на этот же товар 500", false, false},
		{"оплатил картой рекламу 125 рублей", true, false},
		{"почему его продажи упали на треть", false, true},
		{"сравни продажи за неделю по обоим товарам", false, true},
		{"спиши молоко и измени цену латте 500", false, false},
		{"а вчера", false, true},
	} {
		domain, history := modelContext(tc.text, h, tc.pending, tc.readOnly)
		if domain != "" || len(history) != len(h) {
			t.Errorf("%s => %s, %+v", tc.text, domain, history)
		}
	}
	h[len(h)-1].Text = "Сколько заплатили за доставку?"
	if _, got := modelContext("оплатил 500", h, false, false); len(got) != len(h) {
		t.Fatal("lost the pending question")
	}
	a := assistantAccess{pages: map[string]bool{"/expenses": true}}
	if s := a.instructions(""); !strings.Contains(s, "expense{") || containsAnyKw(s, "purchase:", "menu_price:", "cash_deposit:", "writeoff:") {
		t.Fatal(s)
	}
}

func TestAssistantSendsOnlyNeededActionAndHistory(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	calls := 0
	stubAnthropic(t, func(req *http.Request) string {
		calls++
		b, err := io.ReadAll(req.Body)
		if err != nil {
			t.Fatal(err)
		}
		s := string(b)
		if containsAnyKw(s, "Старая тема", "menu_price:", "writeoff:", "cash_deposit:", "purchase:") {
			t.Fatal(s)
		}
		switch calls {
		case 1:
			if !strings.Contains(s, "expense{") || strings.Contains(s, "Последнее сообщение") {
				t.Fatal(s)
			}
		case 2:
			if strings.Contains(s, "expense{") || !strings.Contains(s, "Последнее сообщение") || !strings.Contains(s, "Молоко") {
				t.Fatal(s)
			}
		}
		return `{"content":[{"type":"text","text":"Уточните."}],"stop_reason":"end_turn"}`
	})
	for _, q := range []string{"Оплатил картой рекламу 125 рублей", "Почему на складе так мало молока?"} {
		x := operatorAsk(t, r, q, aiWarehouseAskMessage{"user", "Старая тема"}, aiWarehouseAskMessage{"assistant", "Старый ответ"}, aiWarehouseAskMessage{"user", "Последний вопрос"}, aiWarehouseAskMessage{"assistant", "Последнее сообщение"})
		if x.Source != "model" {
			t.Fatal(q, x)
		}
	}
	if calls != 2 {
		t.Fatal(calls)
	}
}

func TestAssistantExpenseAsksForMissingFieldWithoutModel(t *testing.T) {
	r := operatorRouter(t)
	for _, tc := range []struct{ command, reply, source string }{
		{"Запиши расход 850 с карты", "на такси", "card"},
		{"Расход 850", "такси из кассы", "cash"},
		{"Расход 850", "с карты на такси", "card"},
		{"Добавь в расходы такси", "850 с карты", "card"},
		{"Внеси расход на такси с личной карты", "850 ₽", "owner"},
	} {
		first := operatorAsk(t, r, tc.command)
		if first.Intent != "clarify" || first.Source != "local" || first.Expense != nil {
			t.Fatal(first)
		}
		x := operatorAsk(t, r, tc.reply, aiWarehouseAskMessage{"user", tc.command}, aiWarehouseAskMessage{"assistant", first.Answer})
		if e := x.Expense; x.Source != "local" || e == nil || e.Name != "Такси" || e.Amount != 850 || e.PaymentSource != tc.source {
			t.Errorf("%s %s => %+v, %+v", tc.command, tc.reply, x, e)
		}
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM global_expenses") != 0 {
		t.Fatal("draft created a payment")
	}
}
