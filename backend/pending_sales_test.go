package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestPendingSaleAdditions(t *testing.T) {
	previousDB := db
	testDB, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	testDB.SetMaxOpenConns(1)
	db = testDB
	t.Cleanup(func() {
		db = previousDB
		testDB.Close()
	})
	createTables()
	seedCheckoutShift(t, 101)
	wsExec(t, db, `INSERT INTO users(id, username, password, role, data_account_id)
		VALUES (11, 'cashier', '', 'worker', 101), (12, 'other-cashier', '', 'worker', 102)`)
	wsExec(t, db, `INSERT INTO employees(id, account_id, name) VALUES (7, 101, 'Анна')`)
	wsExec(t, db, `INSERT INTO menu_products(id, account_id, name, price)
		VALUES (21, 101, 'Чай', 100), (22, 102, 'Товар другой точки', 200)`)
	wsExec(t, db, `INSERT INTO warehouse_items(id, account_id, name, quantity, unit_cost)
		VALUES (31, 101, 'Листья чая', 30, 3)`)
	wsExec(t, db, `INSERT INTO stock_batches(account_id, warehouse_item_id, quantity, remaining_quantity, unit_cost, created_at)
		VALUES (101, 31, 30, 30, 3, '2026-11-10T10:00:00Z')`)
	wsExec(t, db, `INSERT INTO product_recipes(account_id, product_id, warehouse_item_id, quantity)
		VALUES (101, 21, 31, 1)`)

	gin.SetMode(gin.TestMode)
	router := gin.New()
	cashier := 11
	router.Use(func(c *gin.Context) { c.Set("authedUserID", cashier) })
	router.GET("/pending-sales", getPendingSales)
	router.POST("/pending-sales", createPendingSale)
	router.POST("/pending-sales/:id/items", appendPendingSaleItems)
	router.POST("/pending-sales/:id/confirm", confirmPendingSale)
	router.DELETE("/pending-sales/:id", deletePendingSale)
	request := func(method, path, body string, status int, result any) {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
		}
		if result != nil {
			if err := json.Unmarshal(w.Body.Bytes(), result); err != nil {
				t.Fatalf("decode %s: %v", w.Body, err)
			}
		}
	}
	checkStock := func(want int) {
		t.Helper()
		for _, query := range []string{
			`SELECT quantity FROM warehouse_items WHERE id = 31`,
			`SELECT remaining_quantity FROM stock_batches WHERE warehouse_item_id = 31`,
		} {
			if got := wsCount(t, db, query); got != want {
				t.Errorf("%s: got %d, want %d", query, got, want)
			}
		}
	}

	const original = `{"employeeId":7,"employeeName":"Анна","discountPercent":10,
		"items":[{"productId":21,"name":"Чай","qty":2,"price":100}]}`
	var order PendingSale
	request(http.MethodPost, "/pending-sales", original, http.StatusOK, &order)
	path := fmt.Sprintf("/pending-sales/%d", order.ID)
	checkStock(28)
	// Отложенный чек, созданный до появления привязки резерва к строке.
	wsExec(t, db, `UPDATE pending_sale_reservations SET sale_item_index = -1 WHERE pending_sale_id = ?`, order.ID)
	wsExec(t, db, `UPDATE menu_products SET price = 150 WHERE id = 21`)
	wsExec(t, db, `UPDATE stock_batches SET unit_cost = 5 WHERE warehouse_item_id = 31`)

	const addition = `{"clientRef":"add-1","items":[
		{"productId":21,"name":"Чай","qty":3,"price":150},
		{"name":"Чай","type":"Доп. позиция","qty":1,"price":30}]}`
	cashier = 12
	request(http.MethodPost, path+"/items", addition, http.StatusNotFound, nil)
	cashier = 11
	request(http.MethodPost, path+"/items", `{"clientRef":"unavailable","items":[{"productId":22,"qty":1,"price":200}]}`, http.StatusBadRequest, nil)
	checkStock(28)

	var updated PendingSale
	request(http.MethodPost, path+"/items", addition, http.StatusOK, &updated)
	if updated.ID != order.ID || updated.CreatedAt != order.CreatedAt || updated.EmployeeID != 7 || updated.EmployeeName != "Анна" ||
		updated.Revision != 1 || updated.Subtotal != 680 || updated.DiscountAmount != 68 || updated.Total != 612 {
		t.Fatalf("unexpected updated order: %+v", updated)
	}
	if len(updated.Items) != 3 || updated.Items[0].Price != 100 || updated.Items[1].Price != 150 || updated.Items[2].ProductID != 0 {
		t.Fatalf("original price or new lines changed: %+v", updated.Items)
	}
	checkStock(25)

	request(http.MethodPost, path+"/items", addition, http.StatusOK, &updated)
	if updated.Revision != 1 || len(updated.Items) != 3 {
		t.Fatalf("addition was applied twice: %+v", updated)
	}
	request(http.MethodPost, path+"/items", `{"clientRef":"add-2","items":[{"productId":21,"qty":1,"price":150}]}`, http.StatusOK, &updated)
	var queue []PendingSale
	request(http.MethodGet, "/pending-sales", "", http.StatusOK, &queue)
	if len(queue) != 1 || queue[0].ID != order.ID || queue[0].Revision != 2 || queue[0].Total != 747 {
		t.Fatalf("queue should contain only the updated order: %+v", queue)
	}
	if n := wsCount(t, db, `SELECT COUNT(*) FROM sales`); n != 0 {
		t.Fatalf("addition generated %d sales", n)
	}
	checkStock(24)
	request(http.MethodPost, path+"/confirm", `{"paymentType":"cash","revision":1,"cashGiven":612}`, http.StatusConflict, nil)
	request(http.MethodPost, path+"/confirm", `{"paymentType":"cash","revision":2,"cashGiven":612}`, http.StatusBadRequest, nil)

	var paid Sale
	request(http.MethodPost, path+"/confirm", `{"paymentType":"cash","revision":2,"cashGiven":1000}`, http.StatusOK, &paid)
	if paid.Total != 747 || paid.ChangeAmount != 253 || len(paid.Items) != 4 {
		t.Fatalf("unexpected paid receipt: %+v", paid)
	}
	if paid.Items[0].Cost != 3 || paid.Items[1].Cost != 5 || paid.Items[2].Cost != 0 || paid.Items[3].Cost != 5 {
		t.Fatalf("reservation costs must follow their original lines: %+v", paid.Items)
	}
	checkStock(24)
	request(http.MethodPost, path+"/confirm", `{"paymentType":"cash","revision":2}`, http.StatusConflict, nil)

	request(http.MethodPost, "/pending-sales", original, http.StatusOK, &order)
	path = fmt.Sprintf("/pending-sales/%d", order.ID)
	request(http.MethodPost, path+"/items", addition, http.StatusOK, nil)
	checkStock(19)
	request(http.MethodDelete, path, "", http.StatusOK, nil)
	checkStock(24)
	if n := wsCount(t, db, `SELECT COUNT(*) FROM pending_sale_reservations`); n != 0 {
		t.Fatalf("%d reservations remained after payment and cancellation", n)
	}

	wsExec(t, db, `DELETE FROM product_recipes WHERE product_id = 21`)
	request(http.MethodPost, "/pending-sales", original, http.StatusOK, &order)
	path = fmt.Sprintf("/pending-sales/%d", order.ID)
	checkStock(24)
	wsExec(t, db, `INSERT INTO product_recipes(account_id, product_id, warehouse_item_id, quantity)
		VALUES (101, 21, 31, 1)`)
	request(http.MethodPost, path+"/items", addition, http.StatusOK, nil)
	checkStock(21)
	request(http.MethodPost, path+"/confirm", `{"paymentType":"cash","revision":1}`, http.StatusOK, &paid)
	checkStock(19)
}
