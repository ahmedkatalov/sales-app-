package main

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestIngredientSuggestionsLocalAndScoped(t *testing.T) {
	r := operatorRouter(t)
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	wsExec(t, db, `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<600)
 INSERT INTO warehouse_items(account_id,name,unit,quantity) SELECT 101,'Лишняя позиция '||x,'g',100 FROM seq`)
	ingredientSuggestCache.Lock()
	clear(ingredientSuggestCache.items)
	ingredientSuggestCache.Unlock()
	calls := 0
	stubAnthropic(t, func(req *http.Request) string {
		calls++
		data, _ := io.ReadAll(req.Body)
		if !strings.Contains(string(data), `"max_tokens":192`) || len(data) > 2500 || containsAnyKw(string(data), "Скрытое", "Чужое", "Лишняя позиция", "Фальшивка", "Удалённое") {
			t.Fatalf("unnecessary payload or excessive token budget: %s", data)
		}
		return `{"content":[{"type":"text","text":"{\"suggestions\":[{\"name\":\"Фальшивка\",\"warehouseId\":32},{\"name\":\"Чужое\",\"warehouseId\":36},{\"name\":\"Молоко\",\"warehouseId\":32},{\"name\":\"Молоко\"}]}"}],"stop_reason":"end_turn"}`
	})
	const path = "/ai/ingredient/suggest?accountId=101"
	ask := func(q string) []ingredientSug {
		t.Helper()
		var got struct {
			Suggestions []ingredientSug `json:"suggestions"`
		}
		stockRequest(t, r, "POST", path, fmt.Sprintf(`{"text":%q,"warehouseItems":[{"id":32,"name":"Фальшивка"}]}`, q), 200, &got)
		return got.Suggestions
	}
	ask("абв")
	if list := ask("моло"); len(list) != 2 || calls != 0 || *list[0].WarehouseID != 32 {
		t.Fatal(list, calls)
	}
	for i := 0; i < 2; i++ {
		if list := ask("молко"); len(list) != 1 || list[0].WarehouseID == nil || *list[0].WarehouseID != 32 || calls != 1 {
			t.Fatal(list, calls)
		}
	}
	wsExec(t, db, "UPDATE warehouse_items SET name='Сливки' WHERE id=32")
	if list := ask("молко"); calls != 2 || len(list) != 1 || list[0].WarehouseID != nil {
		t.Fatal(list, calls)
	}
	stockRequest(t, r, "POST", "/ai/ingredient/suggest?accountId=202", `{"text":"Чужое"}`, 403, nil)
	wsExec(t, db, `UPDATE users SET role='worker' WHERE id=11`)
	wsExec(t, db, `INSERT INTO user_permissions(user_id,owner_account_id,workspace_id,pages) VALUES(11,1,0,'["/ai-warehouse"]')`)
	stockRequest(t, r, "POST", path, `{"text":"Сливки"}`, 403, nil)
}
func TestMenuSuggestionsStockStaysLocal(t *testing.T) {
	r := operatorRouter(t)
	r.POST("/ai/menu/suggest", suggestMenuProduct)
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	stubAnthropic(t, func(req *http.Request) string {
		data, _ := io.ReadAll(req.Body)
		if !strings.Contains(string(data), `"max_tokens":768`) || containsAnyKw(string(data), "Фальшивка", "кокосовое", "Сироп") {
			t.Fatalf("unnecessary menu payload: %s", data)
		}
		return `{"content":[{"type":"text","text":"{\"displayName\":\"Латте\",\"ingredients\":[{\"name\":\"Молоко\",\"unit\":\"л\",\"quantity\":0.2,\"warehouseId\":36},{\"name\":\"Молоко\",\"unit\":\"г\",\"quantity\":30,\"warehouseId\":32},{\"name\":\"Чужое\",\"unit\":\"мл\",\"quantity\":10,\"warehouseId\":36}]}"}],"stop_reason":"end_turn"}`
	})
	var got suggestedMenuProduct
	stockRequest(t, r, "POST", "/ai/menu/suggest?accountId=101", `{"name":"Латте","warehouseItems":[{"name":"Фальшивка","id":32}]}`, 200, &got)
	rows := got.Ingredients
	if len(rows) != 3 || rows[0].WarehouseID == nil || *rows[0].WarehouseID != 32 || rows[0].Quantity != 200 || rows[0].Unit != "мл" || rows[1].WarehouseID != nil || rows[2].WarehouseID != nil {
		t.Fatal(rows)
	}
}
