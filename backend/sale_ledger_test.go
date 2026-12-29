package main

import (
	"database/sql"
	"math"
	"testing"
	"time"
)

func ledgerTestTx(t *testing.T) *sql.Tx {
	t.Helper()
	setupReceiptTest(t)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tx.Rollback() })
	return tx
}

func TestReverseSaleLedgerTracksOriginalMonthAndNetAmounts(t *testing.T) {
	tx := ledgerTestTx(t)
	at := time.Date(2026, 8, 1, 2, 0, 0, 0, time.Local).Format(time.RFC3339)
	if _, err := tx.Exec("INSERT INTO account_settings(account_id,day_start_hour) VALUES(?,7)", receiptTestA); err != nil {
		t.Fatal(err)
	}
	save := func(discount float64, lines ...SaleItem) int {
		t.Helper()
		s := Sale{AccountID: receiptTestA, PaymentType: "cash", Items: lines, DiscountPercent: discount}
		if err := recalculateSaleTotals(&s); err != nil {
			t.Fatal(err)
		}
		if err := saveSaleInTx(tx, &s, at, nil); err != nil {
			t.Fatal(err)
		}
		return s.ID
	}
	first := save(17, SaleItem{Name: "Кофе", Qty: 0.1, Price: 201, Cost: 17.123},
		SaleItem{Name: "Кофе", Qty: 0.2, Price: 100, Cost: 33.987},
		SaleItem{Name: "Кофе", Type: "food", Qty: 1, Price: 9.99, Cost: 0.1})
	last := save(10, SaleItem{Name: "Кофе", Qty: 1.5, Price: 200, Cost: 12.3456})
	var month string
	if err := tx.QueryRow("SELECT ledger_month FROM sales WHERE id=?", first).Scan(&month); err != nil || month != "2026-07" {
		t.Fatalf("wrong recorded month %q: %v", month, err)
	}
	if _, err := tx.Exec("UPDATE account_settings SET day_start_hour=0"); err != nil {
		t.Fatal(err)
	}
	if warn, err := reverseSaleLedgerTx(tx, receiptTestA, first, at, month); err != nil || warn {
		t.Fatalf("reversing sale: review=%v, err=%v", warn, err)
	}
	var qty, revenue, cost float64
	if err := tx.QueryRow("SELECT SUM(qty), SUM(qty*price), SUM(qty*cost) FROM items").Scan(&qty, &revenue, &cost); err != nil {
		t.Fatal(err)
	}
	if math.Abs(qty-1.5) > 1e-9 || math.Abs(revenue-270) > 1e-9 || math.Abs(cost-1.5*12.3456) > 1e-9 {
		t.Fatalf("remaining sale: qty=%v, revenue=%v, cost=%v", qty, revenue, cost)
	}
	if warn, err := reverseSaleLedgerTx(tx, receiptTestA, last, at, month); err != nil || warn {
		t.Fatalf("reversing last sale: review=%v, err=%v", warn, err)
	}
	if err := tx.QueryRow("SELECT IFNULL(SUM(qty),0) FROM items").Scan(&qty); err != nil || qty != 0 {
		t.Fatalf("remaining qty=%v, err=%v", qty, err)
	}
}

func TestReverseSaleLedgerLegacyAndManualChanges(t *testing.T) {
	tx := ledgerTestTx(t)
	at := time.Date(2026, 8, 14, 12, 0, 0, 0, time.Local).Format(time.RFC3339)
	_, err := tx.Exec(`
		INSERT INTO folders(id,account_id,name) VALUES(1,?1,'Напитки'),(2,?2,'Напитки');
		INSERT INTO months(id,folder_id,month) VALUES(1,1,'2026-08'),(2,2,'2026-08');
		INSERT INTO items(id,folder_id,month_id,name,qty,price,cost) VALUES
			(1,1,1,'Чай',2,5.25,2),(2,1,1,'Лимон',1,0.04,0),(3,2,2,'Лимон',1,0.04,0);
		INSERT INTO sales(id,account_id,total) SELECT 1,account_id,0.09 FROM folders WHERE id=1;
		INSERT INTO sale_items(sale_id,name,qty,total,cost) VALUES(1,'Чай',1,0.05,1),(1,'Лимон',1,0.05,0);
	`, receiptTestA, receiptTestB)
	if err != nil {
		t.Fatal(err)
	}
	if warn, err := reverseSaleLedgerTx(tx, receiptTestA, 1, at, ""); err != nil || warn {
		t.Fatalf("legacy sale: review=%v, err=%v", warn, err)
	}
	var count int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM items WHERE
		(id=1 AND qty=1 AND ROUND(price,2)=10.45 AND cost=3) OR (id=2 AND qty=0) OR (id=3 AND qty=1)`).Scan(&count); err != nil || count != 3 {
		t.Fatalf("discount or workspace mix-up: count=%d, err=%v", count, err)
	}
	if _, err := tx.Exec(`
		INSERT INTO items(folder_id,month_id,name,qty,price,cost) VALUES(1,1,'Чай',1,0.05,1);
		UPDATE items SET qty=1, price=0.01 WHERE id=2;
	`); err != nil {
		t.Fatal(err)
	}
	if warn, err := reverseSaleLedgerTx(tx, receiptTestA, 1, at, ""); err != nil || !warn {
		t.Fatalf("ambiguous or modified rows require manual review: review=%v, err=%v", warn, err)
	}
	if err := tx.QueryRow("SELECT SUM(qty) FROM items").Scan(&count); err != nil || count != 4 {
		t.Fatalf("manual ledger data changed: count=%d, err=%v", count, err)
	}
}

func TestReverseSaleLedgerDoesNotTouchReplacementItem(t *testing.T) {
	tx := ledgerTestTx(t)
	at := time.Date(2026, 8, 14, 12, 0, 0, 0, time.Local).Format(time.RFC3339)
	sale := Sale{AccountID: receiptTestA, PaymentType: "cash", Items: []SaleItem{{Name: "Латте", Price: 250, Qty: 1}}}
	if err := recalculateSaleTotals(&sale); err != nil {
		t.Fatal(err)
	}
	if err := saveSaleInTx(tx, &sale, at, nil); err != nil {
		t.Fatal(err)
	}
	// Повторное создание позиции с теми же именем и суммой не делает её
	// частью старого чека.
	if _, err := tx.Exec(`
		DELETE FROM items;
		INSERT INTO items(folder_id,month_id,name,qty,price,cost)
		SELECT folder_id,id,'Латте',1,250,0 FROM months;`); err != nil {
		t.Fatal(err)
	}
	if warn, err := reverseSaleLedgerTx(tx, receiptTestA, sale.ID, at, "2026-08"); err != nil || !warn {
		t.Fatalf("missing original requires review: review=%v, err=%v", warn, err)
	}
	var qty float64
	if err := tx.QueryRow("SELECT SUM(qty) FROM items").Scan(&qty); err != nil || qty != 1 {
		t.Fatalf("replacement item changed: qty=%v, err=%v", qty, err)
	}
}
