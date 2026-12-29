package main

import (
	"database/sql"
	"fmt"
	"testing"
)

const saleStockTime = "2024-01-03T10:00:00Z"

func stockTx(t *testing.T, run func(tx *sql.Tx)) {
	t.Helper()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	run(tx)
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func checkSaleStockRestore(t *testing.T, saleID int, legacy, review bool) {
	t.Helper()
	stockTx(t, func(tx *sql.Tx) {
		got, err := restoreSaleStockTx(tx, 101, saleID, "2024-02-01T10:00:00Z", legacy)
		if got != review || err != nil {
			t.Fatalf("restore %d: review=%t, want %t; err=%v", saleID, got, review, err)
		}
	})
}

func TestSaleStockOriginalBatches(t *testing.T) {
	r := stockRouter(t)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,unit_cost,created_at)
		VALUES (101,31,2,2,4,'2020-01-02')`)
	stockTx(t, func(tx *sql.Tx) {
		for _, qty := range []float64{0.25, 4.75} {
			if _, err := consumeSaleStockTx(tx, 101, 42, 31, qty, "Продажа", "Продажа #42 · Чай", "sale", saleStockTime); err != nil {
				t.Fatal(err)
			}
		}
	})
	assertStockBalance(t, -2, -2*(0.75*10+2*4)/2.75)
	stockRequest(t, r, "POST", "/items/31/purchase", `{"unit":"ml","quantity":5,"price":15}`, 200, nil)
	assertStockBalance(t, 3, 9)
	// Следующая продажа остаётся списанной из новой закупки.
	stockTx(t, func(tx *sql.Tx) {
		if _, err := consumeSaleStockTx(tx, 101, 43, 31, 1, "Продажа", "", "sale", saleStockTime); err != nil {
			t.Fatal(err)
		}
	})
	checkSaleStockRestore(t, 42, false, false)
	checkSaleStockRestore(t, 42, false, false)
	assertStockBalance(t, 7, 30)
	if wsCount(t, db, "SELECT COUNT(*) FROM warehouse_movements WHERE movement_type='release' AND quantity=5") != 1 {
		t.Fatal("expected a single compensating movement")
	}
}

func TestSaleStockPaidAfterRecipeChange(t *testing.T) {
	call := checkoutFixture(t)
	wsExec(t, db, "INSERT INTO menu_products(id,account_id,name,price) VALUES (10,?,'Кофе',350)", receiptTestA)
	wsExec(t, db, "INSERT INTO warehouse_items(id,account_id,name,quantity) VALUES (30,?,'Зёрна',100)", receiptTestA)
	wsExec(t, db, "INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,unit_cost) VALUES (?,30,100,100,2)", receiptTestA)
	wsExec(t, db, "INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,quantity) VALUES(?,10,30,18)", receiptTestA)
	const body = `{"paymentType":"cash","items":[{"productId":10,"qty":1,"price":350}]}`
	var pending, paid, direct Sale
	call("POST", "/pending-sales", body, 200, &pending)
	wsExec(t, db, "UPDATE product_recipes SET quantity=15 WHERE product_id=10")
	call("POST", "/sales", body, 200, &direct)
	call("POST", fmt.Sprintf("/pending-sales/%d/confirm", pending.ID), `{"paymentType":"cash"}`, 200, &paid)
	wsExec(t, db, "DELETE FROM product_recipes WHERE product_id=10")
	for _, step := range []struct{ id, want int }{{paid.ID, 85}, {direct.ID, 100}} {
		stockTx(t, func(tx *sql.Tx) {
			review, err := restoreSaleStockTx(tx, receiptTestA, step.id, saleStockTime, false)
			if review || err != nil {
				t.Fatalf("restore %d: review=%t, err=%v", step.id, review, err)
			}
		})
		if got := wsCount(t, db, "SELECT quantity FROM warehouse_items WHERE id=30"); got != step.want {
			t.Fatalf("restored quantity=%d, want %d", got, step.want)
		}
	}
}

func TestSaleStockPendingAndDirectShareBatch(t *testing.T) {
	stockRouter(t)
	stockTx(t, func(tx *sql.Tx) {
		for line := 0; line < 2; line++ {
			if _, err := reserveWarehouseFIFOTx(tx, 5, 101, 23, line, 31, 0.25, saleStockTime); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := reserveWarehouseFIFOTx(tx, 6, 101, 23, 0, 31, 0.25, saleStockTime); err != nil {
			t.Fatal(err)
		}
		if _, err := consumeSaleStockTx(tx, 101, 44, 31, 0.5, "Продажа", "", "sale", saleStockTime); err != nil {
			t.Fatal(err)
		}
		if err := savePendingSaleStockTx(tx, 101, 44, 5); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec("DELETE FROM pending_sale_reservations WHERE pending_sale_id=5"); err != nil {
			t.Fatal(err)
		}
	})
	assertStockBalance(t, -0.25, -2.5)
	checkSaleStockRestore(t, 44, false, false)
	assertStockBalance(t, 0.75, 7.5)
	if wsCount(t, db, "SELECT COUNT(*) FROM pending_sale_reservations WHERE pending_sale_id=6") != 1 {
		t.Fatal("another order's reservation was modified")
	}
}

func TestSaleStockLegacyDoesNotGuessRecipeOrBatch(t *testing.T) {
	for _, ambiguous := range []bool{false, true} {
		stockRouter(t)
		wsExec(t, db, "INSERT INTO sales(id,account_id,created_at) VALUES (42,101,?)", saleStockTime)
		wsExec(t, db, "INSERT INTO sale_items(sale_id,product_id) VALUES (42,12)")
		wsExec(t, db, "INSERT INTO product_recipes(account_id, product_id, warehouse_item_id, quantity) VALUES(101,12,31,17)")
		stockTx(t, func(tx *sql.Tx) {
			for _, note := range []string{"Продажа #42 · Чай", "Продажа #420 · Чай"} {
				if _, err := consumeWarehouseFIFOTx(tx, 101, 31, 0.25, "Продажа", note, "sale", saleStockTime); err != nil {
					t.Fatal(err)
				}
			}
		})
		if ambiguous {
			wsExec(t, db, `INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,unit_cost,created_at)
				VALUES (101,31,1,0,9,'2019-01-01')`)
		}
		checkSaleStockRestore(t, 42, true, ambiguous)
		if ambiguous {
			assertStockBalance(t, 0.5, 5)
		} else {
			assertStockBalance(t, 0.75, 7.5)
		}
	}
}

func TestSaleStockCorruptAllocationRollsBack(t *testing.T) {
	stockRouter(t)
	wsExec(t, db, `UPDATE stock_batches SET remaining_quantity=0 WHERE id=1`)
	wsExec(t, db, `INSERT INTO stock_batches(id,account_id,warehouse_item_id,quantity,remaining_quantity) VALUES (2,102,31,1,0)`)
	wsExec(t, db, `INSERT INTO sale_stock(account_id,sale_id,warehouse_item_id,batch_id,quantity)
		VALUES(101,42,31,1,1),(101,42,31,2,1)`)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := restoreSaleStockTx(tx, 101, 42, saleStockTime, false); err == nil {
		t.Fatal("accepted a batch from another point")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if wsCount(t, db, "SELECT SUM(remaining_quantity) FROM stock_batches") != 0 {
		t.Fatal("inventory changed after rollback")
	}
}
