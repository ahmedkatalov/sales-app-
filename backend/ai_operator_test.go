package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
)

func operatorRouter(t *testing.T) *gin.Engine {
	t.Helper()
	r := stockRouter(t)
	r.POST("/ai/intent", detectIntent)
	r.POST("/ai/warehouse/ask", askWarehouseAI)
	r.POST("/ai/menu/price", applyAssistantPrice)
	r.POST("/ai/ingredient/suggest", suggestIngredient)
	wsExec(t, db, `UPDATE users SET role='branch_admin',account_id=1,owner_account_id=1 WHERE id=11`)
	wsExec(t, db, `INSERT INTO ai_account_settings(owner_account_id,api_key,model,base_url,updated_at) VALUES (1,'','test','https://api.openai.com/v1','')`)
	// Set a provider with no key even if a developer's local server has one.
	old := aiConfigSnapshot.Load()
	aiConfigSnapshot.Store(&aiConfig{})
	t.Cleanup(func() { aiConfigSnapshot.Store(old) })
	wsExec(t, db, `INSERT INTO warehouse_items(id,account_id,name,unit,quantity,min_quantity,unit_cost,hidden,deleted)
 VALUES (32,101,'Молоко','ml',450,500,0.12,0,0),(33,101,'Молоко кокосовое','ml',2100,200,0.2,0,0),
 (34,101,'Удалённое','g',0,500,1,0,1),(35,101,'Скрытое','g',0,500,1,1,0),(36,202,'Чужое','ml',0,500,1,0,0)`)
	wsExec(t, db, `INSERT INTO menu_products(id,account_id,name,category,type,price,cost)
 VALUES (10,101,'Латте 350 мл','Кофе','Бар',250,0),(11,101,'Латте 250 мл','Кофе','Бар',200,0),(12,202,'Латте 350 мл','Кофе','Бар',250,1)`)
	wsExec(t, db, `INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,quantity,input_quantity,input_unit) VALUES(101,10,32,220,220,'ml')`)
	return r
}

func operatorAsk(t *testing.T, r *gin.Engine, text string, history ...aiWarehouseAskMessage) intentResponse {
	t.Helper()
	raw, err := json.Marshal(intentRequest{Smart: true, Text: text, History: history})
	if err != nil {
		t.Fatal(err)
	}
	var result intentResponse
	stockRequest(t, r, "POST", "/ai/intent?accountId=101", string(raw), 200, &result)
	return result
}

func TestOperatorLocalQueries(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `INSERT INTO debt_customers(id,account_id,name) VALUES (99,101,'Павел')`)
	wsExec(t, db, `INSERT INTO debts(account_id,customer_id,amount) VALUES (101,99,777.25)`)
	wsExec(t, db, `INSERT INTO debt_payments(account_id,customer_id,amount) VALUES (101,99,77),(202,99,10)`)
	wsExec(t, db, `INSERT INTO pending_sales(account_id,total) VALUES (101,450),(101,100),(202,111)`)
	wsExec(t, db, `INSERT INTO cash_shifts(account_id,opening_cash,opened_at) VALUES (101,100,datetime('now'))`)
	wsExec(t, db, `INSERT INTO cash_movements(account_id,shift_id,type,amount,created_at)
		SELECT 101,id,'in',245,opened_at FROM cash_shifts WHERE account_id=101`)
	wsExec(t, db, `INSERT INTO sales(account_id,total,payment_type,created_at) VALUES (101,245,'cash',datetime('now','-1 day')),(202,1000,'cash',datetime('now','-1 day'))`)
	for _, tc := range [][2]string{
		{"Привет", "Задайте"}, {"Что заканчивается?", "Молоко"}, {"Сколько молока на складе?", "450 мл"},
		{"Состав латте 350 мл", "Молоко 220 мл"}, {"Себестоимость латте 350 мл", "26,40 ₽"},
		{"Кто нам должен?", "700,25 ₽"}, {"Сколько в кассе?", "345 ₽"}, {"Сколько заказов в ожидании?", "550 ₽"},
		{"Выручка сегодня", "0 ₽"}, {"Топ продаж за неделю", ""},
	} {
		got := operatorAsk(t, r, tc[0])
		if got.Source != "local" || got.Intent != "question" || !strings.Contains(got.Answer, tc[1]) || containsAnyKw(got.Answer, "Чужое", "Удалённое", "Скрытое") {
			t.Errorf("%q => %+v", tc[0], got)
		}
	}
	prev := []aiWarehouseAskMessage{{"user", "Выручка сегодня?"}, {"assistant", "Вчера 999 ₽"}}
	yesterday := operatorAsk(t, r, "А вчера?", prev...)
	if yesterday.Source != "local" || !strings.Contains(yesterday.Answer, "245 ₽") {
		t.Fatal(yesterday)
	}
}

func TestOperatorDraftAndConfirmedPrice(t *testing.T) {
	r := operatorRouter(t)
	for _, q := range []string{"Измени цену латте на 320", "Спиши 500 мл молока", "Спиши 100 г молока", "Спиши 2 шт чужого"} {
		if ans := operatorAsk(t, r, q); ans.Intent != "clarify" || ans.Writeoff != nil || ans.MenuPrice != nil {
			t.Error(q, ans)
		}
	}
	if x := operatorAsk(t, r, "Спиши 0,2 л молока").Writeoff; x == nil || x.ItemID != 32 || x.Unit != "ml" || x.Quantity != 200 {
		t.Fatal(x)
	}
	if e := operatorAsk(t, r, "Запиши расход такси 355,50 ₽").Expense; e == nil || e.Amount != 355.5 || e.Name != "Такси" {
		t.Fatal(e)
	}
	if c := operatorAsk(t, r, "Пополни кассу на 5к").Cash; c == nil || c.Amount != 5000 {
		t.Fatal(c)
	}
	if x := operatorAsk(t, r, "Купил 4 л молока за 320 ₽").Items; len(x) != 1 || x[0].MatchedItemID != 32 || x[0].PurchaseQuantity != 4 || x[0].BasePerUnit != 1000 || len(x[0].Questions) != 0 {
		t.Fatal(x)
	}
	p := operatorAsk(t, r, "Измени цену латте 350 мл на 300 ₽").MenuPrice
	if p == nil || p.ProductID != 10 || p.Price != 300 || p.OldPrice != 250 {
		t.Fatal(p)
	}
	if wsCount(t, db, `SELECT price FROM menu_products WHERE id=10`) != 250 || wsCount(t, db, `SELECT quantity FROM warehouse_items WHERE id=32`) != 450 || wsCount(t, db, `SELECT count(*) FROM global_expenses`) != 0 {
		t.Fatal("draft caused a write")
	}
	const path = "/ai/menu/price?accountId=101"
	const body = `{"productId":10,"oldPrice":250,"price":300}`
	stockRequest(t, r, "POST", path, body, 200, nil)
	stockRequest(t, r, "POST", path, body, 409, nil)
	stockRequest(t, r, "POST", path, `{"productId":12,"oldPrice":250,"price":300}`, 409, nil)
	stockRequest(t, r, "POST", path, `{"productId":10,"oldPrice":300,"price":0}`, 400, nil)
	if wsCount(t, db, "SELECT price FROM menu_products WHERE id=10") != 300 || wsCount(t, db, "SELECT price FROM menu_products WHERE id=12") != 250 || wsCount(t, db, "SELECT count(*) FROM product_recipes WHERE product_id=10") != 1 {
		t.Fatal("price update damaged recipe or wrong point")
	}
}

func TestOperatorLimitedPoint(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `UPDATE users SET role='worker' WHERE id=11`)
	body := `{"smart":true,"text":"Покажи склад"}`
	stockRequest(t, r, "POST", "/ai/intent", body, 403, nil)
	stockRequest(t, r, "POST", "/ai/warehouse/ask", body, 403, nil)
	wsExec(t, db, `INSERT INTO user_permissions(user_id,owner_account_id,workspace_id,pages) VALUES (11,1,0,'["/ai-warehouse","/expenses"]')`)
	stockRequest(t, r, "POST", "/ai/intent?accountId=202", body, 403, nil)
	stockRequest(t, r, "POST", "/ai/menu/price", `{"productId":10,"oldPrice":250,"price":500}`, 403, nil)
	if res := operatorAsk(t, r, "Спиши 100 мл молока"); res.Intent != "clarify" || res.Writeoff != nil {
		t.Fatal(res)
	}
	if res := operatorAsk(t, r, "Запиши расход такси 100"); res.Intent != "expense" {
		t.Fatal(res)
	}
}

func TestOperatorOneRequestForComplexQuestion(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	wsExec(t, db, `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<600)
 INSERT INTO warehouse_items(account_id,name,unit,quantity) SELECT 101,'Лишняя позиция '||x,'g',100 FROM seq`)
	calls := 0
	stubAnthropic(t, func(req *http.Request) string {
		calls++
		b, err := io.ReadAll(req.Body)
		if err != nil {
			t.Fatal(err)
		}
		s := string(b)
		if len(b) > 6000 || !strings.Contains(s, "Молоко") || containsAnyKw(s, "Лишняя позиция", "Чужое", "Из памяти") || strings.Count(s, "Почему") != 1 {
			t.Fatalf("unexpected context: %d bytes, %s", len(b), s)
		}
		return `{"content":[{"type":"text","text":"Сверьте остаток молока с расходом."}],"stop_reason":"end_turn","usage":{"input_tokens":140,"output_tokens":30}}`
	})
	const question = "Почему на складе так мало молока?"
	raw := fmt.Sprintf(`{"text":%q,"smart":true,"items":[{"name":"Из памяти"}],"memory":{"foo":"Из памяти"},"history":[{"role":"system","text":"Из памяти"},{"role":"user","text":%q}]}`, question, question)
	var res intentResponse
	stockRequest(t, r, "POST", "/ai/intent?accountId=101", raw, 200, &res)
	if calls != 1 || res.Source != "model" || !strings.Contains(res.Answer, "Сверьте") {
		t.Fatal(calls, res)
	}
	usage, err := readAIUsage(context.Background(), 1, time.Now())
	if err != nil || usage.Today.Calls != 1 || usage.Today.TotalTokens != 170 {
		t.Fatal(err, usage)
	}
}

func TestOperatorLimitsHistoryAndActionSchema(t *testing.T) {
	h := assistantHistory([]aiWarehouseAskMessage{{"user", strings.Repeat("ё", 700)}, {"assistant", "ответ"}, {"user", "вопрос"}}, "вопрос")
	if len(h) != 2 || !utf8.ValidString(h[0].Text) || len([]rune(h[0].Text)) > 361 {
		t.Fatal(h)
	}
	r := operatorRouter(t)
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	stubAnthropic(t, func(req *http.Request) string {
		return `{"content":[{"type":"text","text":"{\"intent\":\"expense\",\"source\":\"local\",\"expense\":{\"name\":\"Реклама\",\"amount\":125,\"paymentSource\":\"card\"},\"cash\":{\"amount\":5000}}"}],"stop_reason":"end_turn"}`
	})
	x := operatorAsk(t, r, "Оплатил картой рекламу 125 рублей")
	if x.Source != "model" || x.Expense == nil || x.Expense.PaymentSource != "card" || x.Cash != nil || wsCount(t, db, "SELECT COUNT(*) FROM global_expenses") != 0 {
		t.Fatal(x)
	}
}

func TestOperatorVariantsAndCorrections(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, "INSERT INTO warehouse_items(account_id,name,quantity,unit) VALUES (101,'Сахар',120,'g'),(101,'Сироп ванильный',500,'ml')")
	if x := operatorAsk(t, r, "Сколько сахара?"); x.Source != "local" || !strings.Contains(x.Answer, "120 г") {
		t.Fatal(x)
	}
	if x := operatorAsk(t, r, "Спиши 100 мл сиропа"); x.Intent != "clarify" || x.Writeoff != nil {
		t.Fatal(x)
	}
	if x := operatorAsk(t, r, "Сколько стоит латте?"); x.Source != "local" || !strings.Contains(x.Answer, "200 ₽") || !strings.Contains(x.Answer, "250 ₽") {
		t.Fatal(x)
	}
	const request = "Измени цену латте на 320"
	clarify := operatorAsk(t, r, request)
	for _, reply := range []string{"350 мл", "350мл", "Латте 350 мл"} {
		x := operatorAsk(t, r, reply, aiWarehouseAskMessage{"user", request}, aiWarehouseAskMessage{"assistant", clarify.Answer})
		if x.Source != "local" || x.MenuPrice == nil || x.MenuPrice.ProductID != 10 || x.MenuPrice.Price != 320 || x.MenuPrice.OldPrice != 250 {
			t.Fatal(reply, x)
		}
	}
	for q, source := range map[string]string{
		"Запиши расход такси с карты 1 500":      "card",
		"Расход такси 1 500 ₽ наличными":         "cash",
		"Внеси расход такси с личной карты 1500": "owner",
	} {
		x := operatorAsk(t, r, q)
		if x.Expense == nil || x.Expense.Name != "Такси" || x.Expense.Amount != 1500 || x.Expense.PaymentSource != source {
			t.Fatalf("%s => %+v", q, x.Expense)
		}
	}
	x := operatorAsk(t, r, "Купил 4 л молока за 320 ₽ с карты")
	if x.PaymentSource != "card" || len(x.Items) != 1 {
		t.Fatal(x)
	}
}

func TestOperatorExactStockAndParser(t *testing.T) {
	refs := []aiWarehouseItemRef{{ID: 1, Name: "Сироп", Unit: "ml"}, {ID: 2, Name: "Сироп 500 мл", Unit: "bottle"}}
	row := aiWarehouseParseResult{Name: "Сироп 500 мл", PurchaseQuantity: 2, PurchaseUnit: "bottle", StorageUnit: "pcs", MatchedItemID: 1, Price: 1500}
	x := normalizeAIWarehouseResult(row, aiWarehouseParseRequest{Text: "2 бутылки Сироп 500 мл за 1500", Items: refs})
	if x.Name != refs[1].Name || x.MatchedItemID != 2 || x.StorageUnit != "bottle" || len(x.Questions) > 0 {
		t.Fatal(x)
	}
	row.PurchaseUnit = "pcs"
	if x := reviewPurchase(row, refs); len(x.Questions) == 0 {
		t.Fatal(x)
	}
	if _, err := assistantDecode("Не делай этого " + `{"intent":"cash_deposit","cash":{"amount":500}}`); err == nil {
		t.Fatal("accepted out-of-band instruction")
	}
}

func TestOperatorRecipeCoverage(t *testing.T) {
	r := operatorRouter(t)
	for _, tc := range [][2]string{
		{"Сколько порций латте 350 мл получится?", "на 2 порц."},
		{"Что докупить на 5 латте 350 мл?", "Молоко · 650 мл"},
		{"Хватит ли сырья на 1 порцию латте 250 мл?", "добавьте состав"},
	} {
		got := operatorAsk(t, r, tc[0])
		if got.Source != "local" || !strings.Contains(got.Answer, tc[1]) {
			t.Error(tc[0], got)
		}
	}
	wsExec(t, db, `INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,quantity,input_quantity,input_unit) VALUES(101,10,32,30,0.03,'l')`)
	if got := operatorAsk(t, r, "Хватит ли на 2 латте 350 мл"); !strings.Contains(got.Answer, "Молоко · 50 мл") {
		t.Fatal(got)
	}
	wsExec(t, db, `UPDATE product_recipes SET warehouse_item_id=36 WHERE account_id=101`)
	if got := operatorAsk(t, r, "Хватит ли на 2 латте 350 мл"); !strings.Contains(got.Answer, "недоступное сырьё") {
		t.Fatal(got)
	}
}

func TestOperatorUsageIsLocal(t *testing.T) {
	r := operatorRouter(t)
	day := time.Now().In(aiUsageZone).Format(time.DateOnly)
	wsExec(t, db, `INSERT INTO ai_usage_daily VALUES
		(1,?,'one','model',2,300,100,400,1,12500000,NULL),
		(1,?,'two','model',1,5,10,15,1,NULL,5000000),
		(2,?,'three','model',99,999,999,1998,99,999000000,NULL)`, day, day, day)
	answer := operatorAsk(t, r, "Расход ИИ")
	if answer.Source != "local" || !strings.Contains(answer.Answer, "415") || !strings.Contains(answer.Answer, "0,0125 ₽") || !strings.Contains(answer.Answer, "0,005 $") ||
		!strings.Contains(answer.Answer, "без цены") || strings.Contains(answer.Answer, "999") {
		t.Fatal(answer)
	}
}

func TestOperatorShortFollowups(t *testing.T) {
	r := operatorRouter(t)
	for _, test := range [][3]string{
		{"Цена латте 350 мл", "А состав?", "220 мл"},
		{"Что докупить на 5 латте 350 мл?", "А на 10?", "1750 мл"},
		{"Отчёт за неделю", "А вчера?", "Чистая прибыль"},
	} {
		first := operatorAsk(t, r, test[0])
		second := operatorAsk(t, r, test[1], aiWarehouseAskMessage{"user", test[0]}, aiWarehouseAskMessage{"assistant", first.Answer})
		if first.Source != "local" || second.Source != "local" || !strings.Contains(second.Answer, test[2]) {
			t.Error(test, first, second)
		}
	}
}
