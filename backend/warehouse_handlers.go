package main

import (
	"database/sql"
	"errors"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

func normalizeWarehouseUnit(unit string, quantity float64, minQuantity float64) (string, float64, float64) {
	unit = strings.TrimSuffix(strings.TrimSpace(strings.ToLower(unit)), ".")

	switch unit {
	case "kg", "кг", "килограмм", "килограмма", "килограммов":
		return "g", quantity * 1000, minQuantity * 1000
	case "g", "гр", "г", "грамм", "грамма", "граммов":
		return "g", quantity, minQuantity
	case "l", "л", "liter", "литр", "литра", "литров":
		return "ml", quantity * 1000, minQuantity * 1000
	case "ml", "мл", "миллилитр", "миллилитра", "миллилитров":
		return "ml", quantity, minQuantity
	case "", "pcs", "piece", "шт", "штука", "штуки", "штук":
		return "pcs", quantity, minQuantity
	case "bottle", "бут", "бутылка", "бутылки", "бутылок":
		return "bottle", quantity, minQuantity
	case "pack", "упак", "уп", "упаковка", "упаковки", "упаковок":
		return "pack", quantity, minQuantity
	case "box", "кор", "коробка", "коробки", "коробок":
		return "box", quantity, minQuantity
	default:
		return "", 0, 0
	}
}

func isPieceUnit(unit string) bool {
	unit = strings.TrimSpace(strings.ToLower(unit))
	return unit == "pcs" || unit == "bottle" || unit == "pack" || unit == "box"
}

func isBaseWeightOrVolumeUnit(unit string) bool {
	unit = strings.TrimSpace(strings.ToLower(unit))
	return unit == "g" || unit == "ml"
}

func purchaseUnitFromItem(item WarehouseItem) string {
	unit := strings.TrimSpace(item.PurchaseUnit)
	if unit == "" {
		unit = strings.TrimSpace(item.PurchaseUnitSnake)
	}
	if unit == "" {
		unit = strings.TrimSpace(item.Unit)
	}
	return unit
}

func normalizePurchaseQuantity(item WarehouseItem, existingStorageUnit string) (string, float64, float64, string, error) {
	storageUnit, _, minQuantity := normalizeWarehouseUnit(item.Unit, 0, item.MinQuantity)
	if strings.TrimSpace(existingStorageUnit) != "" {
		storageUnit = strings.TrimSpace(strings.ToLower(existingStorageUnit))
	}

	purchaseUnitRaw := purchaseUnitFromItem(item)
	purchaseUnit, normalizedPurchaseQty, _ := normalizeWarehouseUnit(purchaseUnitRaw, item.Quantity, 0)

	if purchaseUnit == "" || storageUnit == "" {
		return storageUnit, 0, minQuantity, "", sql.ErrNoRows
	}

	baseQuantity := normalizedPurchaseQty
	note := ""

	if purchaseUnit == storageUnit {
		baseQuantity = normalizedPurchaseQty
		note = "Закупка в базовой единице"
	} else if isPieceUnit(purchaseUnit) && isBaseWeightOrVolumeUnit(storageUnit) {
		perOne := item.PackagingQuantity
		if perOne <= 0 {
			return storageUnit, 0, minQuantity, "", sql.ErrNoRows
		}
		baseQuantity = item.Quantity * perOne
		note = "Закупка упаковками: " + strconv.FormatFloat(item.Quantity, 'f', 2, 64) + " " + purchaseUnit + " × " + strconv.FormatFloat(perOne, 'f', 2, 64) + " " + storageUnit
	} else if isBaseWeightOrVolumeUnit(purchaseUnit) && isPieceUnit(storageUnit) {
		perOne := item.PackagingQuantity
		if perOne <= 0 {
			return storageUnit, 0, minQuantity, "", sql.ErrNoRows
		}
		baseQuantity = normalizedPurchaseQty / perOne
		note = "Закупка весом/объёмом в штучный товар"
	} else {
		return storageUnit, 0, minQuantity, "", sql.ErrNoRows
	}

	if baseQuantity <= 0 {
		return storageUnit, 0, minQuantity, "", sql.ErrNoRows
	}

	return storageUnit, baseQuantity, minQuantity, note, nil
}

func guessOnePieceToBase(name string, storageUnit string) float64 {
	n := strings.ToLower(name)
	storageUnit = strings.TrimSpace(strings.ToLower(storageUnit))

	if storageUnit == "g" {
		switch {
		case strings.Contains(n, "апельсин"):
			return 180
		case strings.Contains(n, "лимон"):
			return 100
		case strings.Contains(n, "яблок"):
			return 180
		case strings.Contains(n, "банан"):
			return 120
		case strings.Contains(n, "лайм"):
			return 70
		case strings.Contains(n, "яйц"):
			return 60
		default:
			return 100
		}
	}

	if storageUnit == "ml" {
		switch {
		case strings.Contains(n, "сироп"):
			return 700
		case strings.Contains(n, "молок"):
			return 1000
		case strings.Contains(n, "вода"):
			return 1000
		default:
			return 1000
		}
	}

	return 1
}

// rowQuerier абстрагирует QueryRow, чтобы один и тот же код мог работать
// как напрямую через *sql.DB, так и внутри транзакции через *sql.Tx.
// Это важно при SetMaxOpenConns(1): вызов db.* внутри открытой транзакции
// пытается занять второе соединение и приводит к вечной блокировке.
type rowQuerier interface {
	QueryRow(query string, args ...any) *sql.Row
}

func convertRecipeToStorage(q rowQuerier, accID int, warehouseItemID int, inputQty float64, inputUnit string) (float64, string, error) {
	if inputQty <= 0 {
		return 0, "", nil
	}

	var name string
	var storageUnit string
	var lossPercent float64
	var packagingQuantity float64
	if err := q.QueryRow(`
		SELECT name, unit, IFNULL(loss_percent, 0), IFNULL(packaging_quantity, 0)
		FROM warehouse_items
		WHERE id = ? AND account_id = ?
	`, warehouseItemID, accID).Scan(&name, &storageUnit, &lossPercent, &packagingQuantity); err != nil {
		return 0, "", err
	}

	inputUnit = strings.TrimSpace(strings.ToLower(inputUnit))
	if inputUnit == "" {
		inputUnit = storageUnit
	}

	from, normalizedQty, _ := normalizeWarehouseUnit(inputUnit, inputQty, 0)
	storageUnit = strings.TrimSpace(strings.ToLower(storageUnit))

	if from == "" {
		return 0, "Неизвестная единица измерения для " + name, sql.ErrNoRows
	}

	converted := normalizedQty
	note := "Без конвертации"

	if from == storageUnit {
		converted = normalizedQty
		note = "Единицы совпадают"
	} else if (from == "pcs" || from == "bottle" || from == "pack" || from == "box") && (storageUnit == "g" || storageUnit == "ml") {
		perOne := packagingQuantity
		if perOne <= 0 || perOne == 1 {
			perOne = guessOnePieceToBase(name, storageUnit)
		}
		converted = inputQty * perOne
		note = "Умная конвертация: 1 " + inputUnit + " = " + strconv.FormatFloat(perOne, 'f', 2, 64) + " " + storageUnit
	} else if (storageUnit == "pcs" || storageUnit == "bottle" || storageUnit == "pack" || storageUnit == "box") && (from == "g" || from == "ml") {
		perOne := packagingQuantity
		if perOne <= 0 || perOne == 1 {
			perOne = guessOnePieceToBase(name, from)
		}
		converted = normalizedQty / perOne
		note = "Умная конвертация: " + strconv.FormatFloat(perOne, 'f', 2, 64) + " " + from + " = 1 " + storageUnit
	} else {
		return 0, "Нужна конвертация для " + name, sql.ErrNoRows
	}

	if lossPercent > 0 {
		converted = converted * (1 + lossPercent/100)
		note += "; потери +" + strconv.FormatFloat(lossPercent, 'f', 2, 64) + "%"
	}

	if math.IsInf(converted, 0) || math.IsNaN(converted) {
		return 0, "Проверьте количество ингредиента " + name, sql.ErrNoRows
	}
	return converted, note, nil
}

func getWarehouseItems(c *gin.Context) {
	rows, err := db.Query(`
		SELECT id, account_id, name, unit, quantity, price, unit_cost,
		       IFNULL(supplier, ''), IFNULL(expiry_date, ''), IFNULL(min_quantity, 0), IFNULL(note, ''), IFNULL(hidden, 0), IFNULL(created_at, ''), IFNULL(control_mode, 'exact'), IFNULL(loss_percent, 0), IFNULL(inventory_method, 'fifo'), IFNULL(packaging_quantity, 1)
		FROM warehouse_items
		WHERE account_id = ? AND IFNULL(deleted, 0) = 0
		ORDER BY IFNULL(hidden, 0), name
	`, accountID(c))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	items := []WarehouseItem{}
	for rows.Next() {
		var item WarehouseItem
		var hiddenInt int

		if err := rows.Scan(
			&item.ID,
			&item.AccountID,
			&item.Name,
			&item.Unit,
			&item.Quantity,
			&item.Price,
			&item.UnitCost,
			&item.Supplier,
			&item.ExpiryDate,
			&item.MinQuantity,
			&item.Note,
			&hiddenInt,
			&item.CreatedAt,
			&item.ControlMode,
			&item.LossPercent,
			&item.InventoryMethod,
			&item.PackagingQuantity,
		); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		item.Hidden = hiddenInt == 1
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, items)
}

// SQLite lower() в обычной сборке не меняет регистр кириллицы. Сверяем
// полные имена без нечёткого поиска: «Лимон» и «Сироп лимон» — разное сырьё.
func findWarehouseItemTx(tx *sql.Tx, accID int, unit, name string) (int, error) {
	rows, err := tx.Query(`
		SELECT id, name FROM warehouse_items
		WHERE account_id = ? AND unit = ? AND IFNULL(hidden, 0) = 0 AND IFNULL(deleted, 0) = 0
		ORDER BY id DESC
	`, accID, unit)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int
		var candidate string
		if err := rows.Scan(&id, &candidate); err != nil {
			return 0, err
		}
		if strings.EqualFold(strings.Join(strings.Fields(candidate), " "), name) {
			return id, nil
		}
	}
	return 0, rows.Err()
}

func createWarehouseItem(c *gin.Context) {
	saveWarehousePurchase(c, 0)
}

func purchaseWarehouseItem(c *gin.Context) {
	itemID, err := strconv.Atoi(c.Param("id"))
	if err != nil || itemID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите товар склада"})
		return
	}
	saveWarehousePurchase(c, itemID)
}

// Партия, движение и итог по сырью должны сохраняться одной операцией.
func saveWarehousePurchase(c *gin.Context, itemID int) {
	var item WarehouseItem
	if err := c.ShouldBindJSON(&item); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	accID := accountID(c)
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	saved, status, err := saveWarehousePurchaseTx(tx, accID, itemID, item, time.Now().Format(time.RFC3339))
	if err != nil {
		c.JSON(status, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if itemID == 0 {
		linkUnlinkedRecipes(accID, saved.ID, saved.Name)
	}
	c.JSON(http.StatusOK, saved)
}

// Both a single restock and an entire assistant invoice use the same lot,
// movement and valuation logic. Callers own the transaction and recipe links.
func saveWarehousePurchaseTx(tx *sql.Tx, accID, itemID int, item WarehouseItem, now string) (WarehouseItem, int, error) {
	create := itemID == 0
	if create {
		item.Name = strings.Join(strings.Fields(item.Name), " ")
		if item.Name == "" {
			return WarehouseItem{}, http.StatusBadRequest, errors.New("Укажите название сырья")
		}
	}
	if item.Quantity <= 0 || item.MinQuantity < 0 || item.Price < 0 || item.Price > maxSaleCents/100.0 || item.LossPercent < 0 {
		return WarehouseItem{}, http.StatusBadRequest, errors.New("Проверьте количество, стоимость закупки и минимальный остаток")
	}
	item.Price = roundMoney(item.Price)
	var existingUnit string
	if !create {
		if err := tx.QueryRow(`SELECT unit FROM warehouse_items WHERE id = ? AND account_id = ? AND IFNULL(deleted,0)=0`, itemID, accID).Scan(&existingUnit); err != nil {
			return WarehouseItem{}, http.StatusNotFound, errors.New("Товар склада не найден")
		}
		if item.Unit == "" {
			item.Unit = existingUnit
		}
	}
	unit, qty, minQty, note, err := normalizePurchaseQuantity(item, existingUnit)
	if err != nil || math.IsInf(qty, 0) || math.IsInf(minQty, 0) || math.IsInf(item.Price/qty, 0) {
		return WarehouseItem{}, http.StatusBadRequest, errors.New("Проверьте количество и единицы закупки. Для пересчёта упаковок укажите вес или объём одной штуки.")
	}
	if strings.TrimSpace(item.Note) != "" {
		note = item.Note + "; " + note
	}
	if create {
		itemID, err = findWarehouseItemTx(tx, accID, unit, item.Name)
		if err != nil {
			return WarehouseItem{}, http.StatusInternalServerError, err
		}
	}
	if itemID == 0 {
		if item.ControlMode == "" {
			item.ControlMode = "exact"
		}
		if item.InventoryMethod == "" {
			item.InventoryMethod = "fifo"
		}
		if item.PackagingQuantity <= 0 {
			item.PackagingQuantity = 1
		}
		res, err := tx.Exec(`
			INSERT INTO warehouse_items(account_id, name, unit, quantity, price, unit_cost, supplier, expiry_date, min_quantity, note, created_at, control_mode, loss_percent, inventory_method, packaging_quantity)
			VALUES(?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, accID, item.Name, unit, item.Supplier, item.ExpiryDate, minQty, note, now, item.ControlMode, item.LossPercent, item.InventoryMethod, item.PackagingQuantity)
		if err != nil {
			return WarehouseItem{}, http.StatusInternalServerError, err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return WarehouseItem{}, http.StatusInternalServerError, err
		}
		itemID = int(id)
	} else if minQty > 0 || item.PackagingQuantity > 1 {
		// Формы пополнения передают свои значения по умолчанию. Сохраняем
		// ранее заданные потери, метод учёта и размер упаковки.
		if _, err := tx.Exec(`
			UPDATE warehouse_items
			SET min_quantity = CASE WHEN ? > 0 THEN ? ELSE min_quantity END,
			    packaging_quantity = CASE WHEN ? > 1 THEN ? ELSE packaging_quantity END
			WHERE id = ? AND account_id = ?
		`, minQty, minQty, item.PackagingQuantity, item.PackagingQuantity, itemID, accID); err != nil {
			return WarehouseItem{}, http.StatusInternalServerError, err
		}
	}
	batch, err := tx.Exec(`
		INSERT INTO stock_batches(account_id, warehouse_item_id, quantity, remaining_quantity, purchase_price, unit_cost, supplier, expiry_date, note, purchase_ref, created_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, accID, itemID, qty, qty, item.Price, item.Price/qty, item.Supplier, item.ExpiryDate, note, strings.TrimSpace(item.PurchaseRef), now)
	if err != nil {
		return WarehouseItem{}, http.StatusInternalServerError, err
	}
	batchID, err := batch.LastInsertId()
	if err != nil {
		return WarehouseItem{}, http.StatusInternalServerError, err
	}
	reason := "Новая закупка"
	if create {
		reason = "Приход"
	}
	if _, err := tx.Exec(`
		INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
		VALUES(?, ?, 'in', ?, ?, ?, ?)
	`, accID, itemID, qty, reason, note, now); err != nil {
		return WarehouseItem{}, http.StatusInternalServerError, err
	}
	saved, err := readWarehouseUpdateTx(tx, itemID, accID)
	if err != nil {
		return WarehouseItem{}, http.StatusInternalServerError, err
	}
	saved.LastBatchID = int(batchID)
	return saved, http.StatusOK, nil
}

func closeWarehouseUpdate(tx *sql.Tx, itemID, accID int) (WarehouseItem, error) {
	item, err := readWarehouseUpdateTx(tx, itemID, accID)
	if err != nil {
		return item, err
	}
	return item, tx.Commit()
}

func readWarehouseUpdateTx(tx *sql.Tx, itemID, accID int) (WarehouseItem, error) {
	var item WarehouseItem
	if err := recalcWarehouseItemTx(tx, itemID, accID); err != nil {
		return item, err
	}
	var hiddenInt int
	err := tx.QueryRow(`
		SELECT id, account_id, name, unit, quantity, price, unit_cost, IFNULL(supplier, ''), IFNULL(expiry_date, ''), IFNULL(min_quantity, 0), IFNULL(note, ''), IFNULL(hidden, 0), IFNULL(created_at, ''), IFNULL(control_mode, 'exact'), IFNULL(loss_percent, 0), IFNULL(inventory_method, 'fifo'), IFNULL(packaging_quantity, 1)
		FROM warehouse_items WHERE id = ? AND account_id = ?
	`, itemID, accID).Scan(&item.ID, &item.AccountID, &item.Name, &item.Unit, &item.Quantity, &item.Price, &item.UnitCost, &item.Supplier, &item.ExpiryDate, &item.MinQuantity, &item.Note, &hiddenInt, &item.CreatedAt, &item.ControlMode, &item.LossPercent, &item.InventoryMethod, &item.PackagingQuantity)
	if err != nil {
		return item, err
	}
	item.Hidden = hiddenInt == 1
	return item, nil
}

func getWarehouseMovements(c *gin.Context) {
	rows, err := db.Query(`
		SELECT
			m.id,
			m.account_id,
			m.warehouse_item_id,
			IFNULL(w.name, ''),
			IFNULL(w.unit, ''),
			m.movement_type,
			m.quantity,
			IFNULL(m.reason, ''),
			IFNULL(m.note, ''),
			IFNULL(m.created_at, '')
		FROM warehouse_movements m
		LEFT JOIN warehouse_items w ON w.id = m.warehouse_item_id AND w.account_id = m.account_id
		WHERE m.account_id = ?
		ORDER BY m.id DESC
		LIMIT 300
	`, accountID(c))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []WarehouseMovement{}

	for rows.Next() {
		var m WarehouseMovement

		if err := rows.Scan(
			&m.ID,
			&m.AccountID,
			&m.WarehouseItemID,
			&m.ItemName,
			&m.Unit,
			&m.MovementType,
			&m.Quantity,
			&m.Reason,
			&m.Note,
			&m.CreatedAt,
		); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		list = append(list, m)
	}

	c.JSON(http.StatusOK, list)
}

func writeOffWarehouseItem(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)

	var req struct {
		Quantity float64 `json:"quantity"`
		Reason   string  `json:"reason"`
		Note     string  `json:"note"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if req.Quantity <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Количество должно быть больше нуля"})
		return
	}

	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var available float64
	if err := tx.QueryRow(`SELECT quantity FROM warehouse_items WHERE id = ? AND account_id = ? AND IFNULL(deleted, 0) = 0`, id, accID).Scan(&available); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Сырьё не найдено"})
		return
	}

	if available+stockTolerance < req.Quantity {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Недостаточно остатка на складе"})
		return
	}

	if strings.TrimSpace(req.Reason) == "" {
		req.Reason = "Утиль"
	}

	if _, err := consumeWarehouseFIFOTx(tx, accID, id, req.Quantity, req.Reason, req.Note, "writeoff", time.Now().Format(time.RFC3339)); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Недостаточно остатка на складе"})
		return
	}

	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// inventoryWarehouseItem — физическая инвентаризация: пользователь вводит
// ФАКТИЧЕСКИЙ остаток после пересчёта, система сама сводит с учётным:
// недостачу списывает по FIFO, излишек приходует по текущей себестоимости.
// Это закрывает реальные сценарии: усушка, бой, пересорт, ошибки кассы.
func inventoryWarehouseItem(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)

	var req struct {
		ActualQuantity *float64 `json:"actualQuantity"`
		Note           string   `json:"note"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.ActualQuantity == nil || *req.ActualQuantity < 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите фактический остаток от нуля"})
		return
	}

	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var system, unitCost float64
	if err := tx.QueryRow(`SELECT quantity, IFNULL(unit_cost, 0) FROM warehouse_items WHERE id = ? AND account_id = ? AND IFNULL(deleted, 0) = 0`, id, accID).Scan(&system, &unitCost); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Сырьё не найдено"})
		return
	}

	diff := *req.ActualQuantity - system
	now := time.Now().Format(time.RFC3339)
	note := strings.TrimSpace(req.Note)

	switch {
	case diff < -stockTolerance:
		// Недостача — списываем разницу по FIFO (она всегда ≤ учётного остатка)
		if _, err := consumeWarehouseFIFOTx(tx, accID, id, -diff, "Инвентаризация: недостача", note, "inventory", now); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Не удалось провести недостачу"})
			return
		}
	case diff > stockTolerance:
		// Излишек — приходуем корректирующей партией по себестоимости.
		// Если позиция была обнулена (unit_cost = 0), берём последнюю известную
		// цену из партий, иначе излишек оценился бы в 0 и занизил себестоимость.
		if unitCost <= 0 {
			err := tx.QueryRow(`SELECT unit_cost FROM stock_batches WHERE account_id = ? AND warehouse_item_id = ? AND quantity > 0 AND unit_cost > 0 ORDER BY id DESC LIMIT 1`, accID, id).Scan(&unitCost)
			if err != nil && err != sql.ErrNoRows {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
				return
			}
		}
		if math.IsInf(diff, 0) || math.IsInf(diff*unitCost, 0) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте фактический остаток"})
			return
		}
		if _, err := tx.Exec(`
			INSERT INTO stock_batches(account_id, warehouse_item_id, quantity, remaining_quantity, purchase_price, unit_cost, supplier, expiry_date, note, created_at)
			VALUES(?, ?, ?, ?, ?, ?, '', '', 'Инвентаризация: излишек', ?)
		`, accID, id, diff, diff, diff*unitCost, unitCost, now); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if _, err := tx.Exec(`
			INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
			VALUES(?, ?, 'inventory', ?, 'Инвентаризация: излишек', ?, ?)
		`, accID, id, diff, note, now); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if err := recalcWarehouseItemTx(tx, id, accID); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
	default:
		// Совпало — фиксируем факт сверки в движениях
		if _, err := tx.Exec(`
			INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
			VALUES(?, ?, 'inventory', 0, 'Инвентаризация: совпало', ?, ?)
		`, accID, id, note, now); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
	}

	var newQty float64
	if err := tx.QueryRow(`SELECT quantity FROM warehouse_items WHERE id = ? AND account_id = ? AND IFNULL(deleted, 0) = 0`, id, accID).Scan(&newQty); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "quantity": newQty, "previous": system, "diff": *req.ActualQuantity - system})
}

const stockTolerance = 0.000001

type stockLot struct {
	id                  int
	remaining, unitCost float64
}

// Партии дефицита погашаются самыми ранними доступными поставками.
// Не переписываем партию и не меняем привязку резерва: при отмене ожидания
// возврат в исходную партию восстановит и количество, и стоимость по FIFO.
func offsetStockDeficits(lots []stockLot) {
	credit := 0
	for i := range lots {
		for lots[i].remaining < 0 {
			for credit < len(lots) && lots[credit].remaining <= 0 {
				credit++
			}
			if credit == len(lots) {
				return
			}
			covered := math.Min(-lots[i].remaining, lots[credit].remaining)
			lots[i].remaining += covered
			lots[credit].remaining -= covered
		}
	}
}

func openStockLotsTx(tx *sql.Tx, accID, itemID int) ([]stockLot, error) {
	rows, err := tx.Query(`
		SELECT id, remaining_quantity, IFNULL(unit_cost, 0)
		FROM stock_batches
		WHERE account_id = ? AND warehouse_item_id = ? AND remaining_quantity <> 0
		ORDER BY datetime(created_at), id
	`, accID, itemID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var lots []stockLot
	for rows.Next() {
		var lot stockLot
		if err := rows.Scan(&lot.id, &lot.remaining, &lot.unitCost); err != nil {
			return nil, err
		}
		lots = append(lots, lot)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	offsetStockDeficits(lots)
	return lots, nil
}

func stockBalance(lots []stockLot) (qty, value, unitCost float64) {
	for _, lot := range lots {
		qty += lot.remaining
		value += lot.remaining * lot.unitCost
	}
	if math.Abs(qty) < 1e-10 {
		return 0, 0, 0
	}
	return qty, value, value / qty
}

func recalcWarehouseItemTx(tx *sql.Tx, itemID int, accID int) error {
	lots, err := openStockLotsTx(tx, accID, itemID)
	if err != nil {
		return err
	}
	qty, value, unitCost := stockBalance(lots)
	if math.IsInf(qty, 0) || math.IsInf(value, 0) || math.IsNaN(value) || math.IsInf(unitCost, 0) {
		return sql.ErrNoRows
	}
	res, err := tx.Exec(`
		UPDATE warehouse_items SET quantity = ?, price = ?, unit_cost = ?
		WHERE id = ? AND account_id = ?
	`, qty, value, unitCost, itemID, accID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return sql.ErrNoRows
	}
	return nil
}

type stockReservation struct {
	pendingID       int64
	productID, line int
}

func consumeWarehouseFIFOTx(tx *sql.Tx, accID int, itemID int, qty float64, reason string, note string, movementType string, createdAt string) (float64, error) {
	return deductStockTx(tx, accID, itemID, qty, reason, note, movementType, createdAt, nil)
}

func reserveWarehouseFIFOTx(tx *sql.Tx, pendingSaleID int64, accID, productID, saleItemIndex, itemID int, qty float64, createdAt string) (float64, error) {
	reservation := &stockReservation{pendingID: pendingSaleID, productID: productID, line: saleItemIndex}
	return deductStockTx(tx, accID, itemID, qty, "Резерв ожидания оплаты", "Ожидание оплаты #"+strconv.FormatInt(pendingSaleID, 10), "reserve", createdAt, reservation)
}

// Прямая продажа и ожидание используют одинаковые партии и себестоимость.
// Ручное списание и инвентаризация никогда не должны создавать дефицит.
func deductStockTx(tx *sql.Tx, accID, itemID int, qty float64, reason, note, movementType, createdAt string, reservation *stockReservation) (float64, error) {
	if qty <= 0 || math.IsInf(qty, 0) || math.IsNaN(qty) {
		return 0, sql.ErrNoRows
	}
	lots, err := openStockLotsTx(tx, accID, itemID)
	if err != nil {
		return 0, err
	}
	totalCost := 0.0
	record := func(batchID int64, take, unitCost float64) error {
		totalCost += take * unitCost
		if math.IsInf(totalCost, 0) || math.IsNaN(totalCost) {
			return sql.ErrNoRows
		}
		if reservation == nil {
			return nil
		}
		_, err := tx.Exec(`
			INSERT INTO pending_sale_reservations(pending_sale_id, account_id, product_id, sale_item_index, warehouse_item_id, batch_id, quantity, unit_cost, total_cost, created_at)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, reservation.pendingID, accID, reservation.productID, reservation.line, itemID, batchID, take, unitCost, take*unitCost, createdAt)
		return err
	}
	remaining := qty
	for _, lot := range lots {
		if remaining <= 0 {
			break
		}
		if lot.remaining <= 0 {
			continue
		}
		take := math.Min(lot.remaining, remaining)
		res, err := tx.Exec(`
			UPDATE stock_batches SET remaining_quantity = remaining_quantity - ?
			WHERE id = ? AND account_id = ? AND warehouse_item_id = ? AND remaining_quantity >= ?
		`, take, lot.id, accID, itemID, take)
		if err != nil {
			return 0, err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return 0, sql.ErrNoRows
		}
		if err := record(int64(lot.id), take, lot.unitCost); err != nil {
			return 0, err
		}
		remaining -= take
	}
	if remaining > stockTolerance || remaining == qty {
		deficit := "Продажа без остатка (в минус)"
		if reservation != nil {
			deficit = "Резерв без остатка (в минус)"
		} else if movementType != "sale" {
			return 0, sql.ErrNoRows
		}
		// Для остатков старой версии закешированная цена могла стать отрицательной
		// при погашении дефицита более дешёвой закупкой. Оцениваем по партиям.
		balance, _, unitCost := stockBalance(lots)
		if balance == 0 || unitCost < 0 {
			if err := tx.QueryRow(`
				SELECT COALESCE((
					SELECT unit_cost FROM stock_batches
					WHERE account_id = ? AND warehouse_item_id = ? AND quantity > 0
					ORDER BY datetime(created_at) DESC, id DESC LIMIT 1
				), unit_cost, 0)
				FROM warehouse_items WHERE id = ? AND account_id = ?
			`, accID, itemID, itemID, accID).Scan(&unitCost); err != nil {
				return 0, err
			}
			unitCost = math.Max(0, unitCost)
		}
		res, err := tx.Exec(`
			INSERT INTO stock_batches(account_id, warehouse_item_id, quantity, remaining_quantity, purchase_price, unit_cost, note, created_at)
			VALUES(?, ?, ?, ?, 0, ?, ?, ?)
		`, accID, itemID, -remaining, -remaining, unitCost, deficit, createdAt)
		if err != nil {
			return 0, err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return 0, err
		}
		if err := record(id, remaining, unitCost); err != nil {
			return 0, err
		}
	}
	if _, err := tx.Exec(`
		INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
		VALUES(?, ?, ?, ?, ?, ?, ?)
	`, accID, itemID, movementType, qty, reason, note, createdAt); err != nil {
		return 0, err
	}
	if err := recalcWarehouseItemTx(tx, itemID, accID); err != nil {
		return 0, err
	}
	return totalCost, nil
}

func releasePendingSaleReservationsTx(tx *sql.Tx, pendingSaleID int, accID int, createdAt string) error {
	rows, err := tx.Query(`
		SELECT warehouse_item_id, batch_id, quantity
		FROM pending_sale_reservations
		WHERE pending_sale_id = ? AND account_id = ?
		ORDER BY id
	`, pendingSaleID, accID)
	if err != nil {
		return err
	}
	defer rows.Close()

	type reservation struct {
		WarehouseItemID int
		BatchID         int
		Quantity        float64
	}
	reservations := []reservation{}
	for rows.Next() {
		var r reservation
		if err := rows.Scan(&r.WarehouseItemID, &r.BatchID, &r.Quantity); err != nil {
			return err
		}
		reservations = append(reservations, r)
	}
	if err := rows.Err(); err != nil {
		return err
	}

	changed := make(map[int]bool)
	for _, r := range reservations {
		res, err := tx.Exec(`
			UPDATE stock_batches
			SET remaining_quantity = remaining_quantity + ?
			WHERE id = ? AND account_id = ? AND warehouse_item_id = ?
		`, r.Quantity, r.BatchID, accID, r.WarehouseItemID)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return sql.ErrNoRows
		}
		changed[r.WarehouseItemID] = true
		if _, err := tx.Exec(`
			INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
			VALUES(?, ?, 'release', ?, 'Отмена резерва ожидания оплаты', ?, ?)
		`, accID, r.WarehouseItemID, r.Quantity, "Ожидание оплаты #"+strconv.Itoa(pendingSaleID), createdAt); err != nil {
			return err
		}
	}
	for itemID := range changed {
		if err := recalcWarehouseItemTx(tx, itemID, accID); err != nil {
			return err
		}
	}

	_, err = tx.Exec(`DELETE FROM pending_sale_reservations WHERE pending_sale_id = ? AND account_id = ?`, pendingSaleID, accID)
	return err
}

func getWarehouseBatches(c *gin.Context) {
	itemID, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)

	rows, err := db.Query(`
		SELECT id, warehouse_item_id, quantity, remaining_quantity, purchase_price, unit_cost,
		       IFNULL(supplier, ''), IFNULL(expiry_date, ''), IFNULL(note, ''), IFNULL(created_at, '')
		FROM stock_batches
		WHERE account_id = ? AND warehouse_item_id = ?
		ORDER BY datetime(created_at), id
	`, accID, itemID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []gin.H{}
	var lots []stockLot
	for rows.Next() {
		var id int
		var warehouseItemID int
		var quantity float64
		var remainingQuantity float64
		var purchasePrice float64
		var unitCost float64
		var supplier string
		var expiryDate string
		var note string
		var createdAt string

		if err := rows.Scan(&id, &warehouseItemID, &quantity, &remainingQuantity, &purchasePrice, &unitCost, &supplier, &expiryDate, &note, &createdAt); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		lots = append(lots, stockLot{id: id, remaining: remainingQuantity, unitCost: unitCost})
		if quantity <= 0 {
			continue // Дефицит отражён в движениях. Это не закупка.
		}
		list = append(list, gin.H{
			"id":                id,
			"warehouseItemId":   warehouseItemID,
			"quantity":          quantity,
			"remainingQuantity": remainingQuantity,
			"purchasePrice":     purchasePrice,
			"unitCost":          unitCost,
			"supplier":          supplier,
			"expiryDate":        expiryDate,
			"note":              note,
			"createdAt":         createdAt,
		})
	}

	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	offsetStockDeficits(lots)
	available := make(map[int]float64, len(lots))
	for _, lot := range lots {
		available[lot.id] = lot.remaining
	}
	for _, batch := range list {
		batch["remainingQuantity"] = available[batch["id"].(int)]
	}
	slices.Reverse(list)
	c.JSON(http.StatusOK, list)
}

func updateWarehouseItem(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)

	var req WarehouseItem
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var existing WarehouseItem
	if err := tx.QueryRow(`
		SELECT id, account_id, name, unit, quantity, price, unit_cost, IFNULL(min_quantity, 0), IFNULL(note, ''), IFNULL(control_mode, 'exact'), IFNULL(loss_percent, 0), IFNULL(inventory_method, 'fifo'), IFNULL(packaging_quantity, 1)
		FROM warehouse_items
		WHERE id = ? AND account_id = ?
	`, id, accID).Scan(&existing.ID, &existing.AccountID, &existing.Name, &existing.Unit, &existing.Quantity, &existing.Price, &existing.UnitCost, &existing.MinQuantity, &existing.Note, &existing.ControlMode, &existing.LossPercent, &existing.InventoryMethod, &existing.PackagingQuantity); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Товар склада не найден"})
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = existing.Name
	}
	note := req.Note
	if strings.TrimSpace(note) == "" {
		note = existing.Note
	}
	minQuantity := req.MinQuantity
	if minQuantity <= 0 {
		minQuantity = existing.MinQuantity
	}
	controlMode := req.ControlMode
	if strings.TrimSpace(controlMode) == "" {
		controlMode = existing.ControlMode
	}
	inventoryMethod := req.InventoryMethod
	if strings.TrimSpace(inventoryMethod) == "" {
		inventoryMethod = existing.InventoryMethod
	}
	packagingQuantity := req.PackagingQuantity
	if packagingQuantity <= 0 {
		packagingQuantity = existing.PackagingQuantity
	}
	lossPercent := req.LossPercent
	if lossPercent == 0 {
		lossPercent = existing.LossPercent
	}

	_, err = tx.Exec(`
		UPDATE warehouse_items
		SET name = ?, min_quantity = ?, note = ?, control_mode = ?, loss_percent = ?, inventory_method = ?, packaging_quantity = ?
		WHERE id = ? AND account_id = ?
	`, name, minQuantity, note, controlMode, lossPercent, inventoryMethod, packagingQuantity, id, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	if req.Price > 0 {
		var batchID int
		var qty float64
		if err := tx.QueryRow(`
			SELECT id, quantity
			FROM stock_batches
			WHERE warehouse_item_id = ? AND account_id = ? AND quantity > 0
			  AND IFNULL(note,'') <> 'Инвентаризация: излишек'
			ORDER BY datetime(created_at) DESC, id DESC
			LIMIT 1
		`, id, accID).Scan(&batchID, &qty); err == nil && batchID > 0 && qty > 0 {
			unitCost := req.Price / qty
			if _, err := tx.Exec(`
				UPDATE stock_batches
				SET purchase_price = ?, unit_cost = ?
				WHERE id = ? AND account_id = ?
			`, req.Price, unitCost, batchID, accID); err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
				return
			}
		}
	}

	item, err := closeWarehouseUpdate(tx, id, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, item)
}

func deleteLastWarehousePurchase(c *gin.Context) {
	reverseWarehousePurchase(c, true)
}

func cancelWarehousePurchase(c *gin.Context) {
	reverseWarehousePurchase(c, false)
}

// Отмена по номеру партии и отмена последней закупки должны одинаково
// учитывать проданные позиции, резерв и общий расход по накладной.
func reverseWarehousePurchase(c *gin.Context, last bool) {
	itemID, _ := strconv.Atoi(c.Param("id"))
	batchID, _ := strconv.Atoi(c.Param("batchId"))
	accID := accountID(c)
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	if last {
		if err := tx.QueryRow(`
			SELECT id FROM stock_batches
			WHERE warehouse_item_id = ? AND account_id = ? AND quantity > 0
			  AND IFNULL(note, '') <> 'Инвентаризация: излишек'
			ORDER BY datetime(created_at) DESC, id DESC LIMIT 1
		`, itemID, accID).Scan(&batchID); err != nil {
			c.JSON(http.StatusNotFound, gin.H{"error": "Закупка по этому товару не найдена"})
			return
		}
	}
	var qty, price float64
	var ref, note string
	if err := tx.QueryRow(`
		SELECT quantity, IFNULL(purchase_price, 0), IFNULL(purchase_ref, ''), IFNULL(note, '')
		FROM stock_batches WHERE id = ? AND warehouse_item_id = ? AND account_id = ?
	`, batchID, itemID, accID).Scan(&qty, &price, &ref, &note); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Закупка не найдена"})
		return
	}
	if qty <= 0 || note == "Инвентаризация: излишек" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Отменить можно только закупку"})
		return
	}
	lots, err := openStockLotsTx(tx, accID, itemID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	var remaining float64
	for _, lot := range lots {
		if lot.id == batchID {
			remaining = lot.remaining
			break
		}
	}
	var reserved bool
	if err := tx.QueryRow(`SELECT EXISTS (SELECT 1 FROM pending_sale_reservations WHERE account_id=? AND batch_id=?)`, accID, batchID).Scan(&reserved); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if reserved || remaining <= 0 || remaining < qty-stockTolerance {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Партия уже использована или зарезервирована. Для корректировки проведите пересчёт."})
		return
	}
	if _, err := tx.Exec(`DELETE FROM stock_batches WHERE id = ? AND account_id = ? AND warehouse_item_id = ?`, batchID, accID, itemID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`
		INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
		VALUES(?, ?, 'out', ?, 'Отмена закупки', ?, ?)
	`, accID, itemID, qty, note, time.Now().Format(time.RFC3339)); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	var removed float64
	if ref != "" {
		removed, err = reversePurchaseExpenseTx(tx, accID, ref, price)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
	}
	if err := recalcWarehouseItemTx(tx, itemID, accID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "expenseRemoved": removed})
}

func reversePurchaseExpenseTx(tx *sql.Tx, accID int, ref string, price float64) (float64, error) {
	var remainingBatches int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM stock_batches WHERE account_id = ? AND purchase_ref = ?`, accID, ref).Scan(&remainingBatches); err != nil {
		return 0, err
	}
	if remainingBatches == 0 {
		var total float64
		if err := tx.QueryRow(`SELECT IFNULL(SUM(amount),0) FROM global_expenses WHERE account_id = ? AND purchase_ref = ?`, accID, ref).Scan(&total); err != nil {
			return 0, err
		}
		_, err := tx.Exec(`DELETE FROM global_expenses WHERE account_id = ? AND purchase_ref = ?`, accID, ref)
		return roundMoney(total), err
	}
	// Одна накладная имеет один общий расход. Уменьшаем сумму один раз.
	var expenseID int
	var amount float64
	err := tx.QueryRow(`SELECT id, amount FROM global_expenses WHERE account_id = ? AND purchase_ref = ? ORDER BY id LIMIT 1`, accID, ref).Scan(&expenseID, &amount)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	removed := math.Min(price, amount)
	_, err = tx.Exec(`UPDATE global_expenses SET amount = ? WHERE account_id = ? AND id = ?`, roundMoney(amount-removed), accID, expenseID)
	return roundMoney(removed), err
}

func getDeletedWarehouseItems(c *gin.Context) {
	rows, err := db.Query(`
		SELECT id, account_id, name, unit, quantity, price, unit_cost,
		       IFNULL(supplier, ''), IFNULL(expiry_date, ''), IFNULL(min_quantity, 0), IFNULL(note, ''), IFNULL(hidden, 0), IFNULL(created_at, ''), IFNULL(control_mode, 'exact'), IFNULL(loss_percent, 0), IFNULL(inventory_method, 'fifo'), IFNULL(packaging_quantity, 1), IFNULL(deleted_at, ''), IFNULL(delete_reason, ''), IFNULL(delete_note, '')
		FROM warehouse_items
		WHERE account_id = ? AND IFNULL(deleted, 0) = 1
		ORDER BY datetime(IFNULL(deleted_at, created_at)) DESC, id DESC
		LIMIT 300
	`, accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []gin.H{}
	for rows.Next() {
		var item WarehouseItem
		var hiddenInt int
		var deletedAt, deleteReason, deleteNote string
		if err := rows.Scan(&item.ID, &item.AccountID, &item.Name, &item.Unit, &item.Quantity, &item.Price, &item.UnitCost, &item.Supplier, &item.ExpiryDate, &item.MinQuantity, &item.Note, &hiddenInt, &item.CreatedAt, &item.ControlMode, &item.LossPercent, &item.InventoryMethod, &item.PackagingQuantity, &deletedAt, &deleteReason, &deleteNote); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		item.Hidden = hiddenInt == 1
		list = append(list, gin.H{
			"id":           item.ID,
			"accountId":    item.AccountID,
			"name":         item.Name,
			"unit":         item.Unit,
			"quantity":     item.Quantity,
			"price":        item.Price,
			"unitCost":     item.UnitCost,
			"supplier":     item.Supplier,
			"expiryDate":   item.ExpiryDate,
			"minQuantity":  item.MinQuantity,
			"note":         item.Note,
			"createdAt":    item.CreatedAt,
			"deletedAt":    deletedAt,
			"deleteReason": deleteReason,
			"deleteNote":   deleteNote,
			"totalValue":   item.Quantity * item.UnitCost,
		})
	}

	c.JSON(http.StatusOK, list)
}

func deleteWarehouseItem(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)

	var req struct {
		Reason string `json:"reason"`
		Note   string `json:"note"`
	}
	_ = c.ShouldBindJSON(&req)

	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "Удалено вручную"
	}
	note := strings.TrimSpace(req.Note)
	now := time.Now().Format(time.RFC3339)

	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var name string
	var qty float64
	var unit string
	if err := tx.QueryRow(`
		SELECT name, quantity, unit
		FROM warehouse_items
		WHERE id = ? AND account_id = ? AND IFNULL(deleted, 0) = 0
	`, id, accID).Scan(&name, &qty, &unit); err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Товар склада не найден или уже удалён"})
		return
	}

	var reserved bool
	if err := tx.QueryRow(`SELECT EXISTS (SELECT 1 FROM pending_sale_reservations WHERE account_id=? AND warehouse_item_id=?)`, accID, id).Scan(&reserved); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if reserved {
		c.JSON(http.StatusConflict, gin.H{"error": "Сырьё зарезервировано. Сначала оплатите или отмените ожидающий заказ."})
		return
	}

	_, err = tx.Exec(`
		UPDATE warehouse_items
		SET deleted = 1, hidden = 1, deleted_at = ?, delete_reason = ?, delete_note = ?
		WHERE id = ? AND account_id = ?
	`, now, reason, note, id, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	// Сохраняем состав в рецепте, но больше не списываем удалённое сырьё.
	// При новом приходе ингредиент можно будет снова привязать по имени.
	if _, err := tx.Exec(`
		UPDATE product_recipes
		SET warehouse_item_id = 0, ingredient_name = ?,
			input_quantity = COALESCE(NULLIF(input_quantity, 0), quantity),
			input_unit = COALESCE(NULLIF(input_unit, ''), ?), conversion_note = 'pending_link'
		WHERE account_id = ? AND warehouse_item_id = ?
	`, name, unit, accID, id); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`
		INSERT INTO warehouse_movements(account_id, warehouse_item_id, movement_type, quantity, reason, note, created_at)
		VALUES(?, ?, 'delete', ?, ?, ?, ?)
	`, accID, id, qty, reason, note, now); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "deletedAt": now, "name": name, "quantity": qty, "unit": unit, "reason": reason, "note": note})
}

func hideWarehouseItem(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)

	var req struct {
		Hidden bool `json:"hidden"`
	}

	_ = c.ShouldBindJSON(&req)

	hidden := 0
	if req.Hidden {
		hidden = 1
	}

	_, err := db.Exec(`
		UPDATE warehouse_items
		SET hidden = ?
		WHERE id = ? AND account_id = ?
	`, hidden, id, accID)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.JSON(http.StatusOK, gin.H{"success": true, "hidden": req.Hidden})
}

func normalizeWarehouseName(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))

	replacer := strings.NewReplacer(
		"ё", "е",
		"  ", " ",
		"-", " ",
		"_", " ",
		".", "",
		",", "",
		"'", "",
		"\"", "",
		"(", "",
		")", "",
	)

	name = replacer.Replace(name)

	words := strings.Fields(name)
	for i, w := range words {
		runes := []rune(w)
		if len(runes) > 4 {
			last := runes[len(runes)-1]
			if last == 'а' || last == 'ы' || last == 'и' || last == 'о' || last == 'е' || last == 'у' {
				w = string(runes[:len(runes)-1])
			}
		}
		words[i] = w
	}

	// Транслитерация кириллицы в латиницу — чтобы "максибон" и "maxibon"
	// считались одним и тем же (кросс-скриптовое сопоставление брендов).
	return translitCyrToLat(strings.Join(words, " "))
}

// translitCyrToLat приводит русское написание к латинице по фонетике,
// чтобы Левенштейн-сравнение работало между кириллицей и латиницей.
// Латинские символы проходят без изменений.
func translitCyrToLat(s string) string {
	// Диграфы сначала (важно для брендов): кс -> x
	s = strings.ReplaceAll(s, "кс", "x")

	table := map[rune]string{
		'а': "a", 'б': "b", 'в': "v", 'г': "g", 'д': "d", 'е': "e", 'ж': "zh",
		'з': "z", 'и': "i", 'й': "i", 'к': "k", 'л': "l", 'м': "m", 'н': "n",
		'о': "o", 'п': "p", 'р': "r", 'с': "s", 'т': "t", 'у': "u", 'ф': "f",
		'х': "h", 'ц': "c", 'ч': "ch", 'ш': "sh", 'щ': "sch", 'ъ': "", 'ы': "y",
		'ь': "", 'э': "e", 'ю': "yu", 'я': "ya",
	}

	var b strings.Builder
	for _, r := range s {
		if lat, ok := table[r]; ok {
			b.WriteString(lat)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func minInt(a int, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a int, b int) int {
	if a > b {
		return a
	}
	return b
}

func levenshteinDistance(a string, b string) int {
	ar := []rune(a)
	br := []rune(b)

	if len(ar) == 0 {
		return len(br)
	}
	if len(br) == 0 {
		return len(ar)
	}

	dp := make([][]int, len(ar)+1)
	for i := range dp {
		dp[i] = make([]int, len(br)+1)
	}

	for i := 0; i <= len(ar); i++ {
		dp[i][0] = i
	}
	for j := 0; j <= len(br); j++ {
		dp[0][j] = j
	}

	for i := 1; i <= len(ar); i++ {
		for j := 1; j <= len(br); j++ {
			cost := 0
			if ar[i-1] != br[j-1] {
				cost = 1
			}

			dp[i][j] = minInt(
				minInt(dp[i-1][j]+1, dp[i][j-1]+1),
				dp[i-1][j-1]+cost,
			)
		}
	}

	return dp[len(ar)][len(br)]
}

func similarityScore(a string, b string) float64 {
	a = normalizeWarehouseName(a)
	b = normalizeWarehouseName(b)

	if a == "" || b == "" {
		return 0
	}

	if a == b {
		return 1
	}

	if strings.Contains(a, b) || strings.Contains(b, a) {
		return 0.88
	}

	maxLen := maxInt(len([]rune(a)), len([]rune(b)))
	if maxLen == 0 {
		return 0
	}

	dist := levenshteinDistance(a, b)
	score := 1 - (float64(dist) / float64(maxLen))

	if score < 0 {
		return 0
	}

	return score
}

func getSimilarWarehouseItems(c *gin.Context) {
	accID := accountID(c)
	name := strings.TrimSpace(c.Query("name"))
	unit := strings.TrimSpace(c.Query("unit"))

	if name == "" {
		c.JSON(http.StatusOK, []gin.H{})
		return
	}

	normalizedUnit, _, _ := normalizeWarehouseUnit(unit, 0, 0)

	rows, err := db.Query(`
		SELECT id, account_id, name, unit, quantity, price, unit_cost,
		       IFNULL(supplier, ''), IFNULL(expiry_date, ''), IFNULL(min_quantity, 0), IFNULL(note, ''), IFNULL(hidden, 0), IFNULL(created_at, ''), IFNULL(control_mode, 'exact'), IFNULL(loss_percent, 0), IFNULL(inventory_method, 'fifo'), IFNULL(packaging_quantity, 1)
		FROM warehouse_items
		WHERE account_id = ? AND IFNULL(deleted, 0) = 0
		ORDER BY IFNULL(hidden, 0), name
	`, accID)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []gin.H{}

	for rows.Next() {
		var item WarehouseItem
		var hiddenInt int

		if err := rows.Scan(
			&item.ID,
			&item.AccountID,
			&item.Name,
			&item.Unit,
			&item.Quantity,
			&item.Price,
			&item.UnitCost,
			&item.Supplier,
			&item.ExpiryDate,
			&item.MinQuantity,
			&item.Note,
			&hiddenInt,
			&item.CreatedAt,
			&item.ControlMode,
			&item.LossPercent,
			&item.InventoryMethod,
			&item.PackagingQuantity,
		); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		item.Hidden = hiddenInt == 1

		if unit != "" && item.Unit != normalizedUnit {
			continue
		}

		score := similarityScore(name, item.Name)

		if score >= 0.68 {
			list = append(list, gin.H{
				"id":          item.ID,
				"accountId":   item.AccountID,
				"name":        item.Name,
				"unit":        item.Unit,
				"quantity":    item.Quantity,
				"price":       item.Price,
				"unitCost":    item.UnitCost,
				"supplier":    item.Supplier,
				"expiryDate":  item.ExpiryDate,
				"minQuantity": item.MinQuantity,
				"note":        item.Note,
				"hidden":      item.Hidden,
				"createdAt":   item.CreatedAt,
				"score":       score,
			})
		}
	}

	c.JSON(http.StatusOK, list)
}
