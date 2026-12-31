package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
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
func TestIngredientSuggestionsUnavailable(t *testing.T) {
	r := operatorRouter(t)
	const path = "/ai/ingredient/suggest?accountId=101"
	type response struct {
		Message string `json:"message"`
		Retry   bool   `json:"retry"`
	}
	var unconfigured response
	stockRequest(t, r, "POST", path, `{"text":"неизвестный сорт"}`, 200, &unconfigured)
	if unconfigured.Message == "" || unconfigured.Retry {
		t.Fatal("an unconfigured provider should not encourage retries")
	}
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	calls := 0
	stubAnthropic(t, func(*http.Request) string {
		calls++
		return `{"content":[{"type":"text","text":"invalid"}],"stop_reason":"end_turn"}`
	})
	for i := 1; i <= 2; i++ {
		var failure response
		stockRequest(t, r, "POST", path, `{"text":"неизвестный сорт"}`, 200, &failure)
		if failure.Message == "" || !failure.Retry || calls != i {
			t.Fatalf("provider failures should allow an explicit retry: %+v, calls=%d", failure, calls)
		}
	}
}

func TestMenuSuggestionsStockStaysLocal(t *testing.T) {
	menuSuggestCache.Lock()
	clear(menuSuggestCache.items)
	menuSuggestCache.Unlock()
	calls := 0
	r := operatorRouter(t)
	r.POST("/ai/menu/suggest", suggestMenuProduct)
	wsExec(t, db, `UPDATE ai_account_settings SET api_key='test-key-not-valid',model='claude-test',base_url='https://api.anthropic.com/v1'`)
	stubAnthropic(t, func(req *http.Request) string {
		calls++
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

	// The same product is inexpensive to look up, but stock changes and access
	// changes must still be reflected with no prompt sent to the model.
	ask := func(wantID bool, wantCalls int) {
		t.Helper()
		var again suggestedMenuProduct
		stockRequest(t, r, "POST", "/ai/menu/suggest?accountId=101", `{"name":"  лАТте "}`, 200, &again)
		if len(again.Ingredients) != 3 || (again.Ingredients[0].WarehouseID != nil) != wantID || calls != wantCalls {
			t.Fatalf("ingredients=%+v, provider calls=%d, want linked=%v calls=%d", again.Ingredients, calls, wantID, wantCalls)
		}
	}
	ask(true, 1)
	wsExec(t, db, "UPDATE warehouse_items SET hidden=1 WHERE id=32")
	ask(false, 1)
	wsExec(t, db, "UPDATE warehouse_items SET hidden=0 WHERE id=32")
	ask(true, 1)
	wsExec(t, db, `UPDATE ai_account_settings SET model='claude-test-other'`)
	ask(true, 2)
	wsExec(t, db, `UPDATE users SET role='worker' WHERE id=11`)
	wsExec(t, db, `INSERT INTO user_permissions(user_id,owner_account_id,workspace_id,pages) VALUES(11,1,0,'["/ai-warehouse","/work"]')`)
	ask(false, 2)
	wsExec(t, db, `UPDATE user_permissions SET pages='["/ai-warehouse"]' WHERE user_id=11`)
	stockRequest(t, r, "POST", "/ai/menu/suggest?accountId=101", `{"name":"Латте"}`, 403, nil)
}

func TestSuggestionCacheScopeLifetimeAndRetry(t *testing.T) {
	var cache suggestionCache[int]
	ctx := context.Background()
	calls := 0
	load := func() (int, error) { calls++; return calls, nil }
	lookup := func(key suggestionKey, want int) {
		t.Helper()
		if value, err := cache.get(ctx, key, load); err != nil || value != want {
			t.Fatalf("key=%+v, got %d, %v; want %d", key, value, err, want)
		}
	}
	key := suggestionKey{owner: 1, account: 101, user: 11, text: "латте"}
	_, err := cache.get(ctx, key, func() (int, error) { return 0, errors.New("offline") })
	if err == nil || len(cache.items) != 0 {
		t.Fatal("provider failure must not be cached")
	}
	lookup(key, 1)
	lookup(key, 1)
	another := key
	another.account = 102
	lookup(another, 2)
	another = key
	another.user = 22
	lookup(another, 3)
	another = key
	another.base = "other"
	lookup(another, 4)
	cache.items[key].exp = time.Now().Add(-time.Minute)
	lookup(key, 5)
	for i := 1; i <= 201; i++ {
		lookup(suggestionKey{account: i}, 5+i)
	}
	if len(cache.items) > 200 {
		t.Fatalf("cache is unbounded, got %d entries", len(cache.items))
	}
}

func TestSuggestionCacheConcurrentRequests(t *testing.T) {
	var cache suggestionCache[int]
	key := suggestionKey{account: 101, text: "молко"}
	started, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(finished)
		_, _ = cache.get(context.Background(), key, func() (int, error) {
			close(started)
			<-release
			return 42, nil
		})
	}()
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	unexpected := func() (int, error) { return 0, errors.New("duplicate provider call") }
	_, err := cache.get(ctx, key, unexpected)
	close(release)
	<-finished
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected the duplicate to wait without a second provider call; got %v", err)
	}
	if got, err := cache.get(context.Background(), key, unexpected); got != 42 || err != nil {
		t.Fatalf("a cancelled duplicate must not affect the original request: %d %v", got, err)
	}
}
