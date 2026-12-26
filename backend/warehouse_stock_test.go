package main

import (
	"database/sql"
	"encoding/json"
	"math"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func stockRouter(t *testing.T) *gin.Engine {
	t.Helper()
	prev := db
	tdb, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	tdb.SetMaxOpenConns(1)
	db = tdb
	t.Cleanup(func() {
		db = prev
		tdb.Close()
	})
	createTables()
	wsExec(t, tdb, `INSERT INTO users(id, username, password, role, data_account_id)
		VALUES (11, 'stock', '', 'worker', 101)`)
	wsExec(t, tdb, `INSERT INTO warehouse_items(id, account_id, name, unit, quantity, price, unit_cost)
		VALUES (31, 101, 'Сироп', 'ml', 1, 10, 10)`)
	wsExec(t, tdb, `INSERT INTO stock_batches(id, account_id, warehouse_item_id, quantity, remaining_quantity, purchase_price, unit_cost, created_at)
		VALUES (1, 101, 31, 1, 1, 10, 10, '2020-01-01T10:00:00Z')`)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("authedUserID", 11) })
	r.POST("/items", createWarehouseItem)
	r.GET("/items", getWarehouseItems)
	r.DELETE("/items/:id", deleteWarehouseItem)
	r.POST("/items/:id/purchase", purchaseWarehouseItem)
	r.POST("/items/:id/inventory", inventoryWarehouseItem)
	r.POST("/items/:id/writeoff", writeOffWarehouseItem)
	r.GET("/items/:id/batches", getWarehouseBatches)
	r.DELETE("/items/:id/batches/:batchId", cancelWarehousePurchase)
	r.DELETE("/items/:id/last-purchase", deleteLastWarehousePurchase)
	return r
}

func stockRequest(t *testing.T, r *gin.Engine, method, path, body string, status int, result any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != status {
		t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
	}
	if result != nil {
		if err := json.Unmarshal(w.Body.Bytes(), result); err != nil {
			t.Fatal(err)
		}
	}
}

func assertStockBalance(t *testing.T, qty, value float64) {
	t.Helper()
	var gotQty, gotValue, gotCost, batchesQty float64
	if err := db.QueryRow(`SELECT quantity, price, unit_cost,
		(SELECT SUM(remaining_quantity) FROM stock_batches WHERE warehouse_item_id = 31 AND account_id = 101)
		FROM warehouse_items WHERE id = 31 AND account_id = 101`).Scan(&gotQty, &gotValue, &gotCost, &batchesQty); err != nil {
		t.Fatal(err)
	}
	if math.Abs(batchesQty-qty) > 1e-8 || math.Abs(gotQty-qty) > 1e-8 || math.Abs(gotValue-value) > 1e-8 || math.Abs(gotCost*qty-value) > 1e-8 {
		t.Fatalf("got quantity=%g (batches %g), value=%g, cost=%g; want quantity=%g, value=%g", gotQty, batchesQty, gotValue, gotCost, qty, value)
	}
}

func TestWarehouseOverdraftAndReserveRelease(t *testing.T) {
	r := stockRouter(t)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	cost, err := reserveWarehouseFIFOTx(tx, 5, 101, 23, 0, 31, 4, "2024-01-01T10:00:00Z")
	if err != nil || cost != 40 {
		t.Fatalf("reserve = %g, %v", cost, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	// Нельзя отменить минусовую партию как приход и потерять резерв.
	stockRequest(t, r, "DELETE", "/items/31/batches/2", "", 400, nil)
	stockRequest(t, r, "DELETE", "/items/31/last-purchase", "", 400, nil)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":2,"price":8}`, 200, nil)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":5,"price":10}`, 200, nil)
	// Минус 3 погасил 2 по 4 и 1 по 2. Осталось 4 по 2.
	assertStockBalance(t, 4, 8)
	var history []struct{ Quantity, RemainingQuantity float64 }
	stockRequest(t, r, "GET", "/items/31/batches", "", 200, &history)
	if len(history) != 3 || history[0].RemainingQuantity != 4 || history[1].RemainingQuantity != 0 {
		t.Fatalf("unexpected purchase history: %+v", history)
	}
	stockRequest(t, r, "DELETE", "/items/31/batches/3", "", 400, nil)
	tx, err = db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	cost, err = consumeWarehouseFIFOTx(tx, 101, 31, 1, "Продажа", "", "sale", "2026-01-03T10:00:00Z")
	if err != nil || cost != 2 {
		t.Fatalf("sale = %g, %v", cost, err)
	}
	if err := releasePendingSaleReservationsTx(tx, 5, 101, "2026-01-03T11:00:00Z"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	// Вернули исходную штуку и 3 из дефицита. Продана 1 из последней партии.
	assertStockBalance(t, 7, 26)
}

func TestWarehousePurchaseTransactions(t *testing.T) {
	r := stockRouter(t)
	wsExec(t, db, `CREATE TRIGGER reject_movement BEFORE INSERT ON warehouse_movements BEGIN SELECT RAISE(ABORT, 'no movement'); END`)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"quantity":1,"unit":"l","price":150}`, 500, nil)
	stockRequest(t, r, "POST", "/items", `{"name":"Молоко","quantity":2,"unit":"l","price":200}`, 500, nil)
	stockRequest(t, r, "DELETE", "/items/31/batches/1", "", 500, nil)
	assertStockBalance(t, 1, 10)
	if wsCount(t, db, "SELECT COUNT(*) FROM warehouse_items") != 1 {
		t.Fatal("orphan stock item")
	}
}

func TestWarehouseCancelLinkedPurchase(t *testing.T) {
	r := stockRouter(t)
	wsExec(t, db, `INSERT INTO global_expenses (account_id, name, amount, purchase_ref)
		VALUES (101, 'Сироп', 120.3, 'shared'),(102, 'Чужой расход', 200, 'shared')`)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":3,"price":20.1,"purchaseRef":"shared"}`, 200, nil)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":7,"price":100.2,"purchaseRef":"shared"}`, 200, nil)
	stockRequest(t, r, "DELETE", "/items/31/batches/2", "", 200, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM global_expenses WHERE account_id=101 AND amount=100.2") != 1 {
		t.Fatal("partial reversal failed")
	}
	stockRequest(t, r, "DELETE", "/items/31/last-purchase", "", 200, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM global_expenses WHERE account_id=101") != 0 || wsCount(t, db, "SELECT amount FROM global_expenses WHERE account_id=102") != 200 {
		t.Fatal("wrong reversal or cross-account change")
	}
	assertStockBalance(t, 1, 10)
}

func TestWarehouseInventoryRequiresExplicitQuantity(t *testing.T) {
	r := stockRouter(t)
	for _, input := range []string{"{}", `{"actualQuantity":null}`, `{"actualQuantity":-1}`} {
		stockRequest(t, r, "POST", "/items/31/inventory", input, 400, nil)
	}
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":1,"price":-40}`, 400, nil)
	stockRequest(t, r, "POST", "/items/31/writeoff", `{"quantity":2}`, 400, nil)
	assertStockBalance(t, 1, 10)
	stockRequest(t, r, "POST", "/items/31/inventory", `{"actualQuantity":0}`, 200, nil)
	assertStockBalance(t, 0, 0)
	stockRequest(t, r, "POST", "/items/31/inventory", `{"actualQuantity":2}`, 200, nil)
	assertStockBalance(t, 2, 20)
}

func TestWarehouseRecipeConversionUsesPackageAndLoss(t *testing.T) {
	stockRouter(t)
	for _, tc := range []struct{ pkg, want float64 }{{1, 700}, {650, 650}} {
		wsExec(t, db, "UPDATE warehouse_items SET packaging_quantity=?, loss_percent=5 WHERE id=31", tc.pkg)
		qty, _, err := convertRecipeToStorage(db, 101, 31, 2, "бут")
		if err != nil || math.Abs(qty-2*tc.want*1.05) > 1e-8 {
			t.Fatalf("package %g: qty=%g, err=%v", tc.pkg, qty, err)
		}
	}
}

func TestWarehouseSeparateIngredients(t *testing.T) {
	r := stockRouter(t)
	wsExec(t, db, `UPDATE warehouse_items SET name='Лимон', unit='g' WHERE id=31`)
	var syrup, refill WarehouseItem
	stockRequest(t, r, "POST", "/items", `{"name":"Сироп лимон","quantity":10,"unit":"g","price":80,"lossPercent":8,"packagingQuantity":120}`, 200, &syrup)
	stockRequest(t, r, "POST", "/items", `{"name":"сироп ЛИМОН","quantity":1,"unit":"кг.","price":200,"lossPercent":3,"packagingQuantity":1}`, 200, &refill)
	if syrup.ID == 31 || syrup.ID != refill.ID || refill.Unit != "g" || refill.Quantity != 1010 || refill.Price != 280 || refill.PackagingQuantity != 120 || refill.LossPercent != 8 {
		t.Fatalf("wrong ingredient or lost settings: %+v, %+v", syrup, refill)
	}
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"неизвестно","quantity":3,"price":300,"packagingQuantity":100}`, 400, nil)
	wsExec(t, db, `CREATE TRIGGER forbid_read_side_effects BEFORE UPDATE ON warehouse_items BEGIN SELECT RAISE(ABORT, 'unexpected write'); END`)
	var items []WarehouseItem
	stockRequest(t, r, "GET", "/items", "", 200, &items)
	if len(items) != 2 || items[0].Name != "Лимон" || items[1].Name != "Сироп лимон" {
		t.Fatalf("manual names should be preserved: %+v", items)
	}
	assertStockBalance(t, 1, 10)
}

func TestWarehouseDeletePreservesRecipeAndReservation(t *testing.T) {
	r := stockRouter(t)
	wsExec(t, db, `INSERT INTO product_recipes(account_id, product_id, warehouse_item_id, quantity, input_quantity, input_unit) VALUES(101, 42, 31, 300, 0.3, 'l')`)
	wsExec(t, db, `INSERT INTO pending_sale_reservations(account_id, pending_sale_id, warehouse_item_id, batch_id, quantity) VALUES(101, 5, 31, 1, 1)`)
	stockRequest(t, r, "DELETE", "/items/31", "{}", 409, nil)
	if wsCount(t, db, "SELECT deleted FROM warehouse_items WHERE id=31") != 0 {
		t.Fatal("deleted stock with pending reservations")
	}
	wsExec(t, db, "DELETE FROM pending_sale_reservations WHERE pending_sale_id=5")
	stockRequest(t, r, "DELETE", "/items/31", "{}", 200, nil)
	if wsCount(t, db, `SELECT COUNT(*) FROM product_recipes WHERE product_id=42 AND warehouse_item_id=0 AND ingredient_name='Сироп' AND input_quantity=0.3 AND input_unit='l'`) != 1 {
		t.Fatal("deleted stock remained linked or recipe lost")
	}
	var refill WarehouseItem
	stockRequest(t, r, "POST", "/items", `{"name":"Сироп","quantity":2,"unit":"l","price":320}`, 200, &refill)
	if refill.ID == 31 || refill.Quantity != 2000 || wsCount(t, db, "SELECT COUNT(*) FROM product_recipes WHERE product_id=42 AND warehouse_item_id=? AND quantity=300", refill.ID) != 1 {
		t.Fatal("recipe did not reattach with correct units")
	}
}

func TestWarehouseOutOfStockAndNewPurchase(t *testing.T) {
	r := stockRouter(t)
	for _, want := range []float64{1, 3} {
		tx, err := db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		cost, err := consumeWarehouseFIFOTx(tx, 101, 31, want, "Продажа", "", "sale", "2024-01-03T10:00:00Z")
		if err != nil || cost != want*10 {
			t.Fatalf("qty=%g, cost=%g err=%v", want, cost, err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	assertStockBalance(t, -3, -30)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":5,"price":15}`, 200, nil)
	assertStockBalance(t, 2, 6)
	stockRequest(t, r, "POST", "/items/31/writeoff", `{"quantity":2.1}`, 400, nil)
	stockRequest(t, r, "POST", "/items/31/writeoff", `{"quantity":2}`, 200, nil)
	assertStockBalance(t, 0, 0)
}

func TestWarehouseOldDeficitCannotGiveNegativeCost(t *testing.T) {
	stockRouter(t)
	// Старая формула давала -15 ₽ за 2 мл вместо 6 ₽.
	wsExec(t, db, `UPDATE stock_batches SET remaining_quantity=0 WHERE id=1`)
	wsExec(t, db, `INSERT INTO stock_batches(account_id, warehouse_item_id, quantity, remaining_quantity, unit_cost, created_at) VALUES
		(101,31,-3,-3,10,'2025-01-01T10:00:00Z'),(101,31,5,5,3,'2025-01-02T10:00:00Z')`)
	wsExec(t, db, `UPDATE warehouse_items SET quantity=2, price=-15, unit_cost=-7.5 WHERE id=31`)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	cost, err := consumeWarehouseFIFOTx(tx, 101, 31, 3, "Продажа", "", "sale", "2026-01-03T10:00:00Z")
	if err != nil || cost != 9 {
		t.Fatalf("expected 3 x 3, got %g, err %v", cost, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	assertStockBalance(t, -1, -3)
}
