package main

import (
	"database/sql"
	"math"
	"strconv"
)

// Фиксируем, из каких партий фактически списали сырьё. Несколько блюд
// могут использовать одну партию. После отмены оставляем связь для истории.
const saleStockSchema = `
	CREATE TABLE IF NOT EXISTS sale_stock (
		account_id INTEGER NOT NULL,
		sale_id INTEGER NOT NULL,
		warehouse_item_id INTEGER NOT NULL,
		batch_id INTEGER NOT NULL,
		quantity REAL NOT NULL CHECK(quantity > 0),
		restored_at TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (account_id, sale_id, warehouse_item_id, batch_id)
	) WITHOUT ROWID;
`

const saleStockUpsert = `
	ON CONFLICT (account_id, sale_id, warehouse_item_id, batch_id)
	DO UPDATE SET quantity = sale_stock.quantity + excluded.quantity`

func consumeSaleStockTx(tx *sql.Tx, accID, saleID, itemID int, qty float64, reason, note, movementType, createdAt string) (float64, error) {
	save := func(batchID int64, take, _ float64) error {
		_, err := tx.Exec(`
			INSERT INTO sale_stock(account_id, sale_id, warehouse_item_id, batch_id, quantity)
			VALUES (?, ?, ?, ?, ?)`+saleStockUpsert, accID, saleID, itemID, batchID, take)
		return err
	}
	return deductStockTx(tx, accID, itemID, qty, reason, note, movementType, createdAt, save)
}

// Подтверждение заказа сохраняет исходные партии всех резервов, включая
// дополнения, до очистки pending_sale_reservations. Повторного списания нет.
func savePendingSaleStockTx(tx *sql.Tx, accID, saleID, pendingSaleID int) error {
	_, err := tx.Exec(`
		INSERT INTO sale_stock(account_id, sale_id, warehouse_item_id, batch_id, quantity)
		SELECT account_id, ?, warehouse_item_id, batch_id, SUM(quantity)
		FROM pending_sale_reservations
		WHERE account_id = ? AND pending_sale_id = ?
		GROUP BY warehouse_item_id, batch_id`+saleStockUpsert, saleID, accID, pendingSaleID)
	return err
}

type saleStockPart struct {
	itemID, batchID int
	qty             float64
}

// В старых прямых продажах есть количество сырья и номер чека, но нет
// связи с партиями. Возвращаем только при однозначном распределении. Старые
// резервы не имеют связи с оплаченным чеком, поэтому требуют сверки.
func legacySaleStockTx(tx *sql.Tx, accID, saleID int) ([]saleStockPart, bool, error) {
	rows, err := tx.Query(`
		WITH used AS (
			SELECT m.warehouse_item_id, m.created_at, SUM(m.quantity) AS qty
			FROM warehouse_movements m
			JOIN sales s ON s.account_id = m.account_id AND s.created_at = m.created_at
			WHERE s.account_id = ? AND s.id = ? AND m.movement_type = 'sale'
			  AND m.note LIKE 'Продажа #' || s.id || ' · %' AND COALESCE(m.deleted,0) = 0
			GROUP BY m.warehouse_item_id, m.created_at
		)
		SELECT u.warehouse_item_id, u.qty, IFNULL(b.id,0), IFNULL(MAX(b.quantity,0) - b.remaining_quantity,0)
		FROM used u LEFT JOIN stock_batches b ON b.account_id = ? AND b.warehouse_item_id = u.warehouse_item_id
		  AND b.remaining_quantity < MAX(b.quantity,0)
		  AND ((b.quantity > 0 AND datetime(b.created_at) <= datetime(u.created_at))
		       OR (b.quantity < 0 AND b.created_at = u.created_at AND b.note = 'Продажа без остатка (в минус)'))
	`, accID, saleID, accID)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	wanted := make(map[int]float64)
	candidates := make(map[int][]saleStockPart)
	for rows.Next() {
		var part saleStockPart
		var qty float64
		if err := rows.Scan(&part.itemID, &qty, &part.batchID, &part.qty); err != nil {
			return nil, false, err
		}
		if part.batchID == 0 || qty <= 0 {
			return nil, true, nil
		}
		wanted[part.itemID] = qty
		candidates[part.itemID] = append(candidates[part.itemID], part)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if len(wanted) == 0 {
		var hasProduct bool
		err := tx.QueryRow(`
			SELECT EXISTS(SELECT 1 FROM sale_items i JOIN sales s ON s.id=i.sale_id
				WHERE s.account_id=? AND s.id=? AND i.product_id>0)
		`, accID, saleID).Scan(&hasProduct)
		return nil, hasProduct, err
	}
	var parts []saleStockPart
	for itemID, qty := range wanted {
		lots := candidates[itemID]
		if len(lots) == 1 && lots[0].qty >= qty {
			lots[0].qty = qty
		}
		var total float64
		for _, lot := range lots {
			total += lot.qty
		}
		if math.Abs(total-qty) > stockTolerance {
			// Без однозначной привязки не возвращаем даже часть чека.
			return nil, true, nil
		}
		parts = append(parts, lots...)
	}
	return parts, false, nil
}

func restoreSaleStockTx(tx *sql.Tx, accID, saleID int, now string, legacy bool) (bool, error) {
	rows, err := tx.Query(`
		SELECT warehouse_item_id, batch_id, quantity, restored_at
		FROM sale_stock WHERE account_id = ? AND sale_id = ?`, accID, saleID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	var parts []saleStockPart
	for rows.Next() {
		var part saleStockPart
		var restored string
		if err := rows.Scan(&part.itemID, &part.batchID, &part.qty, &restored); err != nil {
			return false, err
		}
		if restored != "" {
			return false, nil
		}
		parts = append(parts, part)
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	if len(parts) == 0 && legacy {
		var review bool
		parts, review, err = legacySaleStockTx(tx, accID, saleID)
		if review || err != nil {
			return review, err
		}
		for _, part := range parts {
			if _, err := tx.Exec(`
				INSERT INTO sale_stock(account_id,sale_id,warehouse_item_id,batch_id,quantity)
				VALUES(?,?,?,?,?)`, accID, saleID, part.itemID, part.batchID, part.qty); err != nil {
				return false, err
			}
		}
	}
	changed := make(map[int]float64)
	for _, part := range parts {
		// В приход можно вернуть не больше закупленного. У отрицательной
		// партии верхняя граница — ноль, даже если позже пришла закупка.
		res, err := tx.Exec(`
			UPDATE stock_batches SET remaining_quantity = MIN(MAX(quantity,0), remaining_quantity + ?)
			WHERE account_id = ? AND warehouse_item_id = ? AND id = ?
			  AND remaining_quantity + ? <= MAX(quantity,0) + ?
		`, part.qty, accID, part.itemID, part.batchID, part.qty, stockTolerance)
		if err != nil {
			return false, err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return false, sql.ErrNoRows
		}
		changed[part.itemID] += part.qty
	}
	for itemID, qty := range changed {
		if err := recalcWarehouseItemTx(tx, itemID, accID); err != nil {
			return false, err
		}
		if _, err := tx.Exec(`
			INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
			VALUES (?, ?, 'release', ?, 'Отмена продажи', ?, ?)
		`, accID, itemID, qty, "Чек #"+strconv.Itoa(saleID), now); err != nil {
			return false, err
		}
	}
	_, err = tx.Exec(`UPDATE sale_stock SET restored_at = ? WHERE account_id = ? AND sale_id = ?`, now, accID, saleID)
	return false, err
}
