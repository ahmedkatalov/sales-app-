package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

type saleReader interface {
	QueryRow(string, ...any) *sql.Row
}

// Проверяем новые позиции внутри той же транзакции, которая меняет склад.
// Цена фиксируется на кассе при добавлении, состав и себестоимость берём из
// меню текущей точки. Старые строки отложенного чека остаются неизменными.
func prepareNewItemsTx(tx *sql.Tx, account int, items []SaleItem) error {
	for i := range items {
		item := &items[i]
		item.Name = strings.TrimSpace(item.Name)
		if item.ProductID <= 0 && item.ProductIDSnake > 0 {
			item.ProductID = item.ProductIDSnake
		}
		if item.ProductID <= 0 && item.Type != "Доп. позиция" && item.Type != "Заказ с сайта" && item.Name != "" {
			err := tx.QueryRow("SELECT id FROM menu_products WHERE account_id=? AND lower(name)=lower(?) AND IFNULL(hidden,0)=0 ORDER BY id DESC LIMIT 1", account, item.Name).Scan(&item.ProductID)
			if err != nil && err != sql.ErrNoRows {
				return err
			}
		}
		if item.ProductID > 0 {
			var extra int
			err := tx.QueryRow(`SELECT name, IFNULL(type,''), IFNULL(cost,0), IFNULL(is_extra,0)
				FROM menu_products WHERE id = ? AND account_id = ? AND IFNULL(hidden,0) = 0`,
				item.ProductID, account).Scan(&item.Name, &item.Type, &item.Cost, &extra)
			if errors.Is(err, sql.ErrNoRows) {
				return errors.New("Товар недоступен в этой точке. Обновите меню и проверьте чек")
			}
			if err != nil {
				return err
			}
			item.IsExtra = extra == 1
		} else {
			item.ProductID, item.ProductIDSnake = 0, 0
			item.Cost, item.IsExtra = 0, false
			if item.Type == "" {
				item.Type = "Доп. позиция"
			}
		}
		if strings.TrimSpace(item.Name) == "" {
			return errors.New("Укажите название позиции")
		}
	}
	return nil
}

func recalculateSaleTotals(req *Sale) error {
	if req.AccountID <= 0 || len(req.Items) == 0 {
		return errors.New("Добавьте позиции в чек")
	}
	var subtotal int64
	for i := range req.Items {
		item := &req.Items[i]
		if !(item.Qty > 0) || math.IsInf(item.Qty, 0) {
			return errors.New("Количество позиции должно быть больше нуля")
		}
		if item.Price < 0 {
			return errors.New("Цена позиции не может быть отрицательной")
		}
		line := decimalProduct(item.Price, item.Qty, 100)
		if line > maxSaleCents-subtotal {
			return errors.New("Сумма чека слишком большая")
		}
		item.Total = float64(line) / 100
		subtotal += line
	}
	if !(req.DiscountPercent >= 0 && req.DiscountPercent <= 100) {
		return errors.New("Скидка должна быть от 0 до 100%")
	}
	// Скидку округляем один раз на весь чек. Сумма строк, скидка и итог
	// выражаются целым количеством копеек, включая дополнения к заказу.
	req.Subtotal = float64(subtotal) / 100
	discount := decimalProduct(req.Subtotal, req.DiscountPercent, 1)
	req.DiscountAmount = float64(discount) / 100
	req.Total = float64(subtotal-discount) / 100
	req.ChangeAmount = 0
	allocateSaleRevenue(req)
	return nil
}

func setSalePaymentTx(tx *sql.Tx, req *Sale, cash *float64) error {
	req.CashGiven, req.ChangeAmount = 0, 0
	if req.PaymentType != "transfer" {
		req.CardID = 0
	}
	switch req.PaymentType {
	case "cash":
		req.CashGiven = req.Total
		if cash != nil {
			if !validCashAmount(*cash) {
				return errors.New("Проверьте полученную сумму")
			}
			req.CashGiven = *cash
		}
		if req.CashGiven < req.Total {
			return errors.New("Полученная сумма меньше суммы чека")
		}
		req.ChangeAmount = roundMoney(req.CashGiven - req.Total)
	case "transfer":
		var ok bool
		err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM cards WHERE id=? AND account_id=? AND IFNULL(archived,0)=0)", req.CardID, req.AccountID).Scan(&ok)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("Выберите действующий счёт этой точки для перевода")
		}
	case "debt":
		req.CustomerName = strings.TrimSpace(req.CustomerName)
		if req.CustomerName == "" {
			return errors.New("Введите имя клиента для долга")
		}
		if req.Total <= 0 {
			return errors.New("Сумма долга должна быть больше нуля")
		}
	default:
		return errors.New("Выберите способ оплаты")
	}
	return nil
}

// Имя фиксируется при пробитии. Ни текст из браузера, ни имя оператора,
// отложившего заказ раньше, не заменяют выбранного сейчас кассира.
func bindSaleCashier(tx *sql.Tx, c *gin.Context, req *Sale) bool {
	name, err := cashierForSale(tx, c, req.AccountID, req.EmployeeID)
	if err != nil {
		c.JSON(http.StatusConflict, gin.H{"error": err.Error(), "code": "cashier_required"})
		return false
	}
	req.EmployeeName = name
	return true
}

func saveSaleInTx(tx *sql.Tx, req *Sale, now string, reservedLineCosts map[int]float64) error {
	month, err := saleLedgerMonth(tx, req.AccountID, now)
	if err != nil {
		return err
	}
	res, err := tx.Exec(`INSERT INTO sales(account_id, employee_id, employee_name, payment_type, card_id, subtotal, discount_percent, discount_amount, total, cash_given, change_amount, client_ref, created_at, ledger_month)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, req.AccountID, req.EmployeeID, req.EmployeeName, req.PaymentType, req.CardID, req.Subtotal, req.DiscountPercent, req.DiscountAmount, req.Total, req.CashGiven, req.ChangeAmount, req.ClientRef, now, month)
	if err != nil {
		return err
	}
	saleID, err := res.LastInsertId()
	if err != nil {
		return err
	}

	for i := range req.Items {
		item := req.Items[i]
		actualUnitCost := item.Cost
		if item.ProductID > 0 && item.Qty > 0 {
			reservedCost, wasReserved := reservedLineCosts[i]
			if wasReserved {
				// Зарезервировано при создании отложенного чека — склад уже списан,
				// берём стоимость из резерва (без повторного списания).
				actualUnitCost = reservedCost / item.Qty
			} else {
				// Прямая продажа ИЛИ товар не был зарезервирован (рецепт привязан/добавлен
				// уже ПОСЛЕ создания чека) — списываем склад сейчас, иначе остаток не уменьшится.
				fifoCost, consumed, err := consumeRecipeFIFOForSaleItemTx(tx, req.AccountID, int(saleID), item.ProductID, item.Qty, "Продажа", "Продажа #"+strconv.FormatInt(saleID, 10)+" · "+item.Name, "sale", now)
				if err != nil {
					return err
				}
				if consumed {
					actualUnitCost = fifoCost / item.Qty
				}
			}
		}
		item.Cost = actualUnitCost
		req.Items[i] = item

		ledgerID, err := increaseMonthItemIDTx(tx, req.AccountID, item, month, now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO sale_items(sale_id, product_id, name, type, qty, price, cost, total, is_extra, ledger_item_id, net_total)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, saleID, item.ProductID, item.Name, item.Type, item.Qty, item.Price, item.Cost, item.Total, boolToInt(item.IsExtra), ledgerID, item.NetTotal)
		if err != nil {
			return err
		}
	}

	req.ID = int(saleID)
	req.CreatedAt = now
	if req.PaymentType == "debt" {
		customerID, err := ensureDebtCustomerTx(tx, req.AccountID, req.CustomerName, now)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO debts(account_id, customer_id, sale_id, amount, status, created_at, paid_at) VALUES(?, ?, ?, ?, 'open', ?, '')`, req.AccountID, customerID, req.ID, req.Total, now)
		return err
	}
	return nil
}

func consumeRecipeFIFOForSaleItemTx(tx *sql.Tx, accID, saleID, productID int, saleQty float64, reason string, note string, movementType string, createdAt string) (float64, bool, error) {
	type recipeNeed struct {
		WarehouseItemID int
		Quantity        float64
	}
	rows, err := tx.Query(`SELECT warehouse_item_id, quantity FROM product_recipes WHERE product_id = ? AND account_id = ? ORDER BY id`, productID, accID)
	if err != nil {
		return 0, false, err
	}

	needs := []recipeNeed{}
	for rows.Next() {
		var warehouseItemID int
		var recipeQty float64
		if err := rows.Scan(&warehouseItemID, &recipeQty); err != nil {
			rows.Close()
			return 0, false, err
		}
		needQty := recipeQty * saleQty
		if math.IsInf(needQty, 0) || math.IsNaN(needQty) {
			rows.Close()
			return 0, false, errors.New("Количество позиции слишком большое")
		}
		if needQty > 0 && warehouseItemID > 0 { // несвязанный ингредиент не списываем
			needs = append(needs, recipeNeed{WarehouseItemID: warehouseItemID, Quantity: needQty})
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, false, err
	}
	if err := rows.Close(); err != nil {
		return 0, false, err
	}

	totalCost := 0.0
	for _, need := range needs {
		cost, err := consumeSaleStockTx(tx, accID, saleID, need.WarehouseItemID, need.Quantity, reason, note, movementType, createdAt)
		if err != nil {
			return 0, false, err
		}
		totalCost += cost
	}
	return totalCost, len(needs) > 0, nil
}

// Проверяем смену в транзакции оплаты, после проверки повторного чека.
// Один момент времени определяет и кассовый день, и дату продажи.
func checkSaleShift(c *gin.Context, tx *sql.Tx, account, shiftID int, at time.Time) bool {
	err := requireCurrentCashShift(tx, account, shiftID, at)
	if errors.Is(err, errCashShiftRequired) {
		c.JSON(http.StatusConflict, gin.H{"code": "shift_required", "error": err.Error()})
	} else if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось проверить кассовую смену"})
	}
	return err == nil
}

func createSale(c *gin.Context) {
	// Отсутствие cashGiven означает точную оплату, явно переданный ноль —
	// ноль рублей. Касса и раздел «К оплате» используют одно правило.
	var input struct {
		Sale
		ShiftID  int      `json:"shiftId"`
		Received *float64 `json:"cashGiven"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте данные продажи"})
		return
	}
	req := input.Sale
	req.AccountID = accountID(c)
	req.ClientRef = strings.TrimSpace(req.ClientRef)
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось открыть продажу"})
		return
	}
	defer tx.Rollback()
	if req.ClientRef != "" {
		var id int
		err := tx.QueryRow("SELECT id FROM sales WHERE account_id=? AND client_ref=?", req.AccountID, req.ClientRef).Scan(&id)
		if err == nil {
			// Повтор после таймаута возвращает реальный сохранённый чек,
			// без списания товара и без повторной отправки на ККТ.
			tx.Rollback()
			list, err := querySalesWhere([]string{"s.account_id=?", "s.id=?"}, []any{req.AccountID, id})
			if err == nil && len(list) == 0 {
				c.JSON(http.StatusConflict, gin.H{"error": "Этот чек уже удалён владельцем. Повторная продажа не создана."})
				return
			}
			if err != nil || len(list) != 1 {
				c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить сохранённую продажу"})
				return
			}
			list[0].ClientRef = req.ClientRef
			respondWithPaidSale(c, list[0], false)
			return
		}
		if !errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось проверить продажу"})
			return
		}
	}
	if !bindSaleCashier(tx, c, &req) {
		return
	}
	if err := prepareNewItemsTx(tx, req.AccountID, req.Items); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := recalculateSaleTotals(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := setSalePaymentTx(tx, &req, input.Received); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	at := time.Now()
	if !checkSaleShift(c, tx, req.AccountID, input.ShiftID, at) {
		return
	}
	now := at.Format(time.RFC3339)
	if !claimOnlineOrder(c, tx, req, 0, now) {
		return
	}
	if err := saveSaleInTx(tx, &req, now, nil); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось подтвердить продажу"})
		return
	}
	respondWithPaidSale(c, req, true)
}

func respondWithPaidSale(c *gin.Context, sale Sale, automatic bool) {
	c.JSON(http.StatusOK, struct {
		Sale
		Receipt *purchaseReceipt `json:"receipt,omitempty"`
	}{Sale: sale, Receipt: receiptForPaidSale(c, sale.ID, automatic)})
}

func reservePendingSaleItemsTx(tx *sql.Tx, pendingSaleID int64, req Sale, itemStart int, now string) error {
	for index, item := range req.Items {
		if item.ProductID <= 0 || item.Qty <= 0 {
			continue
		}
		rows, err := tx.Query(`
			SELECT warehouse_item_id, quantity
			FROM product_recipes
			WHERE product_id = ? AND account_id = ?
			ORDER BY id
		`, item.ProductID, req.AccountID)
		if err != nil {
			return err
		}

		type recipeNeed struct {
			WarehouseItemID int
			Quantity        float64
		}
		needs := []recipeNeed{}
		for rows.Next() {
			var warehouseItemID int
			var recipeQty float64
			if err := rows.Scan(&warehouseItemID, &recipeQty); err != nil {
				rows.Close()
				return err
			}
			needQty := recipeQty * item.Qty
			if math.IsInf(needQty, 0) || math.IsNaN(needQty) {
				rows.Close()
				return errors.New("Количество позиции слишком большое")
			}
			if needQty > 0 && warehouseItemID > 0 { // несвязанный ингредиент не резервируем
				needs = append(needs, recipeNeed{WarehouseItemID: warehouseItemID, Quantity: needQty})
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}

		for _, need := range needs {
			if _, err := reserveWarehouseFIFOTx(tx, pendingSaleID, req.AccountID, item.ProductID, itemStart+index, need.WarehouseItemID, need.Quantity, now); err != nil {
				return err
			}
		}
	}
	return nil
}

func reservedLineCostsTx(tx *sql.Tx, order PendingSale) (map[int]float64, error) {
	rows, err := tx.Query(`
		SELECT sale_item_index, product_id, IFNULL(SUM(total_cost), 0)
		FROM pending_sale_reservations
		WHERE pending_sale_id = ? AND account_id = ?
		GROUP BY sale_item_index, product_id
	`, order.ID, order.AccountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	costs, legacyCosts := map[int]float64{}, map[int]float64{}
	for rows.Next() {
		var index, productID int
		var totalCost float64
		if err := rows.Scan(&index, &productID, &totalCost); err != nil {
			return nil, err
		}
		if index < 0 {
			legacyCosts[productID] = totalCost
		} else {
			costs[index] = totalCost
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(legacyCosts) == 0 {
		return costs, nil
	}
	// Резервы старых чеков записаны по товару. Распределяем их между
	// исходными строками, не затрагивая позиции из дополнений.
	originalItems := order.Items
	if len(order.additions) > 0 {
		originalItems = originalItems[:order.additions[0].ItemStart]
	}
	quantities := map[int]float64{}
	for _, item := range originalItems {
		quantities[item.ProductID] += item.Qty
	}
	for index, item := range originalItems {
		if cost, ok := legacyCosts[item.ProductID]; ok && quantities[item.ProductID] > 0 {
			costs[index] = cost * (item.Qty / quantities[item.ProductID])
		}
	}
	return costs, nil
}

func createPendingSale(c *gin.Context) {
	var req Sale
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	req.AccountID = accountID(c)
	req.ClientRef = strings.TrimSpace(req.ClientRef)
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось открыть чек"})
		return
	}
	defer tx.Rollback()
	if req.ClientRef != "" {
		var id int
		err := tx.QueryRow("SELECT pending_sale_id FROM pending_sale_requests WHERE account_id=? AND client_ref=?", req.AccountID, req.ClientRef).Scan(&id)
		if err == nil {
			order, err := loadPendingSaleTx(tx, id, req.AccountID)
			if errors.Is(err, sql.ErrNoRows) {
				c.JSON(http.StatusConflict, gin.H{"error": "Этот чек уже оплачен или отменён"})
			} else if err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить сохранённый чек"})
			} else {
				c.JSON(http.StatusOK, order)
			}
			return
		}
		if !errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось проверить отложенный чек"})
			return
		}
	}
	if !bindSaleCashier(tx, c, &req) {
		return
	}
	if err := prepareNewItemsTx(tx, req.AccountID, req.Items); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := recalculateSaleTotals(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	b, _ := json.Marshal(req.Items)
	now := time.Now().Format(time.RFC3339)
	res, err := tx.Exec(`INSERT INTO pending_sales(account_id, employee_id, seller_name, subtotal, discount_percent, discount_amount, total, items_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`, req.AccountID, req.EmployeeID, req.EmployeeName, req.Subtotal, req.DiscountPercent, req.DiscountAmount, req.Total, string(b), now)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	id, err := res.LastInsertId()
	if err == nil && req.ClientRef != "" {
		_, err = tx.Exec("INSERT INTO pending_sale_requests(account_id,client_ref,pending_sale_id) VALUES(?,?,?)", req.AccountID, req.ClientRef, id)
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить отложенный чек"})
		return
	}
	if !claimOnlineOrder(c, tx, req, id, now) {
		return
	}
	if err := reservePendingSaleItemsTx(tx, id, req, 0, now); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	req.ID = int(id)
	req.CreatedAt = now
	c.JSON(http.StatusOK, PendingSale{Sale: req})
}

const pendingSaleColumns = `id, account_id, employee_id, seller_name, subtotal, discount_percent, discount_amount, total, items_json, created_at, addition_refs`

func scanPendingSale(row interface{ Scan(...any) error }) (PendingSale, error) {
	var sale PendingSale
	var itemsJSON, refsJSON string
	err := row.Scan(&sale.ID, &sale.AccountID, &sale.EmployeeID, &sale.EmployeeName,
		&sale.Subtotal, &sale.DiscountPercent, &sale.DiscountAmount, &sale.Total, &itemsJSON, &sale.CreatedAt, &refsJSON)
	if err != nil {
		return sale, err
	}
	if err := json.Unmarshal([]byte(itemsJSON), &sale.Items); err != nil {
		return sale, err
	}
	if err := json.Unmarshal([]byte(refsJSON), &sale.additions); err != nil {
		return sale, err
	}
	if len(sale.additions) > 0 {
		first := sale.additions[0].ItemStart
		if first < 0 || first > len(sale.Items) {
			return sale, errors.New("Неверный состав дополненного чека")
		}
	}
	sale.Revision = len(sale.additions)
	// Для открытых до обновления чеков сразу показываем ту же округлённую
	// сумму, что будет рассчитана при оплате.
	err = recalculateSaleTotals(&sale.Sale)
	return sale, err
}

func getPendingSales(c *gin.Context) {
	accID := accountID(c)
	rows, err := db.Query(`SELECT `+pendingSaleColumns+` FROM pending_sales WHERE account_id = ? ORDER BY id DESC`, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить ожидающие чеки"})
		return
	}
	defer rows.Close()

	list := []PendingSale{}
	for rows.Next() {
		sale, err := scanPendingSale(rows)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать данные чека"})
			return
		}
		list = append(list, sale)
	}
	if rows.Err() != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить ожидающие чеки"})
		return
	}
	c.JSON(http.StatusOK, list)
}

func loadPendingSaleTx(tx *sql.Tx, id, accID int) (PendingSale, error) {
	return scanPendingSale(tx.QueryRow(`SELECT `+pendingSaleColumns+` FROM pending_sales WHERE id = ? AND account_id = ?`, id, accID))
}

func appendPendingSaleItems(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	var input struct {
		Items     []SaleItem `json:"items"`
		ClientRef string     `json:"clientRef"`
	}
	if err != nil || id <= 0 || c.ShouldBindJSON(&input) != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверные данные дополнения"})
		return
	}
	ref := strings.TrimSpace(input.ClientRef)
	if len(input.Items) == 0 || ref == "" || len(ref) > 96 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Добавьте позиции в чек и повторите сохранение"})
		return
	}

	accID := accountID(c)
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось открыть чек для дополнения"})
		return
	}
	defer tx.Rollback()

	order, err := loadPendingSaleTx(tx, id, accID)
	if errors.Is(err, sql.ErrNoRows) {
		c.JSON(http.StatusNotFound, gin.H{"error": "Чек уже оплачен или отменён"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать чек"})
		return
	}
	// При повторе запроса после таймаута тот же набор уже находится в чеке.
	for _, saved := range order.additions {
		if saved.Ref == ref {
			c.JSON(http.StatusOK, order)
			return
		}
	}

	additions := Sale{AccountID: accID, Items: input.Items}
	if err := prepareNewItemsTx(tx, accID, additions.Items); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	itemStart := len(order.Items)
	order.Items = append(order.Items, additions.Items...)
	if err := recalculateSaleTotals(&order.Sale); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	now := time.Now().Format(time.RFC3339)
	if err := reservePendingSaleItemsTx(tx, int64(id), additions, itemStart, now); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	order.additions = append(order.additions, pendingSaleAddition{Ref: ref, ItemStart: itemStart})
	order.Revision = len(order.additions)
	itemsJSON, err := json.Marshal(order.Items)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось записать позиции чека"})
		return
	}
	refsJSON, _ := json.Marshal(order.additions)
	if _, err := tx.Exec(`UPDATE pending_sales SET subtotal = ?, discount_amount = ?, total = ?, items_json = ?, addition_refs = ?
		WHERE id = ? AND account_id = ?`, order.Subtotal, order.DiscountAmount, order.Total, string(itemsJSON), string(refsJSON), id, accID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить чек"})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить чек"})
		return
	}
	c.JSON(http.StatusOK, order)
}

func confirmPendingSale(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	var payment struct {
		ShiftID      int      `json:"shiftId"`
		PaymentType  string   `json:"paymentType"`
		EmployeeID   *int     `json:"employeeId"`
		CardID       int      `json:"cardId"`
		CashGiven    *float64 `json:"cashGiven"`
		CustomerName string   `json:"customerName"`
		Revision     *int     `json:"revision"`
	}
	if err != nil || id <= 0 || c.ShouldBindJSON(&payment) != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверные данные оплаты"})
		return
	}

	accID := accountID(c)
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()

	// Состав, сверка версии и оплата читаются в одной транзакции с дополнением.
	order, err := loadPendingSaleTx(tx, id, accID)
	if errors.Is(err, sql.ErrNoRows) {
		c.JSON(http.StatusConflict, gin.H{"error": "Этот чек уже обработан"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать чек"})
		return
	}
	revision := 0
	if payment.Revision != nil {
		revision = *payment.Revision
	}
	if revision != order.Revision {
		c.JSON(http.StatusConflict, gin.H{"error": "Чек дополнили. Проверьте обновлённый состав и сумму перед оплатой."})
		return
	}

	req := order.Sale
	// Старые клиенты не присылают поле. Даже в этом случае проверяем,
	// что первоначальный кассир всё ещё доступен в этой точке.
	if payment.EmployeeID != nil {
		req.EmployeeID = *payment.EmployeeID
	}
	if !bindSaleCashier(tx, c, &req) {
		return
	}
	req.PaymentType = payment.PaymentType
	req.CardID = payment.CardID
	req.CustomerName = payment.CustomerName
	if req.PaymentType == "" {
		req.PaymentType = "cash"
	}
	if err := recalculateSaleTotals(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := setSalePaymentTx(tx, &req, payment.CashGiven); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	at := time.Now()
	if !checkSaleShift(c, tx, accID, payment.ShiftID, at) {
		return
	}

	// Идемпотентность: сначала «забираем» отложенный чек его удалением. Транзакции
	// сериализуются на единственном коннекте, поэтому при двойном тапе/гонке только
	// один запрос удалит строку (RowsAffected=1), второй увидит 0 → откат без дубля
	// продажи, долга и записи в леджер.
	claim, err := tx.Exec(`DELETE FROM pending_sales WHERE id = ? AND account_id = ?`, id, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if n, _ := claim.RowsAffected(); n == 0 {
		c.JSON(http.StatusConflict, gin.H{"error": "Этот чек уже обработан"})
		return
	}

	order.Items = req.Items
	reservedCosts, err := reservedLineCostsTx(tx, order)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	now := at.Format(time.RFC3339)
	if err := finishPendingOnlineOrder(tx, accID, id, "done"); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось завершить заказ с сайта"})
		return
	}
	if err := saveSaleInTx(tx, &req, now, reservedCosts); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := savePendingSaleStockTx(tx, accID, req.ID, id); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить списания по чеку."})
		return
	}
	if _, err := tx.Exec(`DELETE FROM pending_sale_reservations WHERE pending_sale_id = ? AND account_id = ?`, id, accID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	respondWithPaidSale(c, req, true)
}

func deletePendingSale(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()

	if err := finishPendingOnlineOrder(tx, accID, id, "accepted"); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось вернуть заказ в список"})
		return
	}
	if err := releasePendingSaleReservationsTx(tx, id, accID, time.Now().Format(time.RFC3339)); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`DELETE FROM pending_sales WHERE id = ? AND account_id = ?`, id, accID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// querySalesWhere — общий загрузчик чеков по произвольному условию (WHERE по
// алиасу s). Возвращает продажи (новые сверху) с батч-подгрузкой позиций, без
// N+1. Используется и обычным списком продаж, и «чеками за смену».
func querySalesWhere(where []string, args []any) ([]Sale, error) {
	rows, err := db.Query(`
		SELECT
			s.id,
			s.account_id,
			IFNULL(s.employee_id, 0),
			COALESCE(NULLIF(s.employee_name, ''), e.name, ''),
			s.payment_type,
			IFNULL(s.card_id, 0),
			IFNULL(c.name, ''),
			s.subtotal,
			s.discount_percent,
			s.discount_amount,
			s.total,
			s.cash_given,
			s.change_amount,
			s.created_at
		FROM active_sales s
		LEFT JOIN employees e ON e.id = s.employee_id AND e.account_id = s.account_id
		LEFT JOIN cards c ON c.id = s.card_id AND c.account_id = s.account_id
		WHERE `+strings.Join(where, " AND ")+`
		ORDER BY s.id DESC
	`, args...)
	if err != nil {
		return nil, err
	}

	list := []Sale{}
	for rows.Next() {
		var s Sale
		if err := rows.Scan(
			&s.ID, &s.AccountID, &s.EmployeeID, &s.EmployeeName, &s.PaymentType,
			&s.CardID, &s.CardName, &s.Subtotal, &s.DiscountPercent, &s.DiscountAmount,
			&s.Total, &s.CashGiven, &s.ChangeAmount, &s.CreatedAt,
		); err != nil {
			rows.Close()
			return nil, err
		}
		list = append(list, s)
	}
	// Закрываем rows до вложенных запросов: при SetMaxOpenConns(1) открытый rows
	// держит единственное соединение и вызвал бы дедлок.
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Батч позиций вместо N+1: одним запросом тянем позиции всех продаж (через
	// подзапрос по тому же WHERE) и группируем по sale_id.
	if len(list) > 0 {
		itemsBySale := map[int][]SaleItem{}
		irows, err := db.Query(`
			SELECT si.sale_id, IFNULL(si.product_id,0), IFNULL(si.name,''), IFNULL(si.type,''), si.qty, si.price,
			       IFNULL(si.cost,0), IFNULL(si.total,si.qty*si.price), IFNULL(si.is_extra,0)
			FROM sale_items si
			WHERE si.sale_id IN (SELECT s.id FROM active_sales s WHERE `+strings.Join(where, " AND ")+`)
			ORDER BY si.id
		`, args...)
		if err != nil {
			return nil, err
		}
		defer irows.Close()
		for irows.Next() {
			var sid, isExtra int
			var item SaleItem
			if err := irows.Scan(&sid, &item.ProductID, &item.Name, &item.Type, &item.Qty, &item.Price, &item.Cost, &item.Total, &isExtra); err != nil {
				return nil, err
			}
			item.IsExtra = isExtra == 1
			itemsBySale[sid] = append(itemsBySale[sid], item)
		}
		if err := irows.Err(); err != nil {
			return nil, err
		}
		for i := range list {
			list[i].Items = itemsBySale[list[i].ID]
			allocateSaleRevenue(&list[i])
		}
	}
	return list, nil
}

func salesFilter(c *gin.Context) ([]string, []any, string, error) {
	accountID := accountID(c)
	off, err := dayOffset(db, accountID)
	if err != nil {
		return nil, nil, "", err
	}
	from := c.Query("from")
	to := c.Query("to")

	where := []string{"s.account_id = ?"}
	args := []any{accountID}

	if from != "" {
		where = append(where, "date(s.created_at, 'localtime'"+off+") >= date(?)")
		args = append(args, from)
	}

	if to != "" {
		where = append(where, "date(s.created_at, 'localtime'"+off+") <= date(?)")
		args = append(args, to)
	}

	return where, args, off, nil
}

func getSales(c *gin.Context) {
	where, args, _, err := salesFilter(c)
	if err != nil {
		financeReadFailed(c)
		return
	}
	list, err := querySalesWhere(where, args)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.JSON(http.StatusOK, list)
}

type productSales struct {
	Name    string  `json:"name"`
	Qty     float64 `json:"qty"`
	Revenue float64 `json:"revenue"`
}

func topSales(products map[string]*productSales, limit int, byRevenue bool) []productSales {
	result := make([]productSales, 0, len(products))
	for _, p := range products {
		row := *p
		row.Revenue = roundMoney(row.Revenue)
		result = append(result, row)
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i], result[j]
		if byRevenue && a.Revenue != b.Revenue {
			return a.Revenue > b.Revenue
		}
		if a.Qty != b.Qty {
			return a.Qty > b.Qty
		}
		if a.Revenue != b.Revenue {
			return a.Revenue > b.Revenue
		}
		return a.Name < b.Name
	})
	if len(result) > limit {
		result = result[:limit]
	}
	return result
}

// Один снимок базы для всей сводки. Читаем по одному чеку, чтобы распределить
// скидку тем же способом, что в помесячном отчёте и карточках товаров.
func getSalesStats(c *gin.Context) {
	where, args, _, err := salesFilter(c)
	if err != nil {
		financeReadFailed(c)
		return
	}
	rows, err := db.Query(`
		SELECT s.id, s.payment_type, s.subtotal, s.discount_amount, s.total,
		       IFNULL(si.id,0), IFNULL(si.name,''), IFNULL(si.qty,0), IFNULL(si.cost,0),
		       COALESCE(si.total,si.price*si.qty,0), IFNULL(si.is_extra,0)
		FROM active_sales s LEFT JOIN sale_items si ON si.sale_id=s.id
		WHERE `+strings.Join(where, " AND ")+`
		ORDER BY s.id, si.id`, args...)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить продажи"})
		return
	}
	defer rows.Close()
	var sale Sale
	var revenue, discount, cash, transfer, debt, cost, extraRevenue, extraQty float64
	var count int
	products, extras := map[string]*productSales{}, map[string]*productSales{}
	addReceipt := func() {
		if sale.ID == 0 {
			return
		}
		count++
		total := roundMoney(sale.Total)
		revenue += total
		discount += roundMoney(sale.DiscountAmount)
		switch sale.PaymentType {
		case "cash":
			cash += total
		case "transfer":
			transfer += total
		case "debt":
			debt += total
		}
		allocateSaleRevenue(&sale)
		for _, item := range sale.Items {
			cost += item.Cost * item.Qty
			group := products
			if item.IsExtra {
				group = extras
				extraRevenue += item.NetTotal
				extraQty += item.Qty
			}
			if group[item.Name] == nil {
				group[item.Name] = &productSales{Name: item.Name}
			}
			group[item.Name].Qty += item.Qty
			group[item.Name].Revenue += item.NetTotal
		}
	}
	for rows.Next() {
		var header Sale
		var item SaleItem
		var itemID int
		if err := rows.Scan(&header.ID, &header.PaymentType, &header.Subtotal, &header.DiscountAmount, &header.Total,
			&itemID, &item.Name, &item.Qty, &item.Cost, &item.Total, &item.IsExtra); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать позиции продажи"})
			return
		}
		if header.ID != sale.ID {
			addReceipt()
			header.Items = sale.Items[:0]
			sale = header
		}
		if itemID != 0 {
			sale.Items = append(sale.Items, item)
		}
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать продажи"})
		return
	}
	addReceipt()
	revenue, cost = roundMoney(revenue), roundMoney(cost)
	grossProfit := roundMoney(revenue - cost)
	c.JSON(http.StatusOK, gin.H{
		"totalRevenue": revenue, "totalDiscount": roundMoney(discount), "salesCount": count,
		"cashTotal": roundMoney(cash), "transferTotal": roundMoney(transfer), "debtTotal": roundMoney(debt),
		"totalCost": cost, "grossProfit": grossProfit, "cleanProfit": grossProfit,
		"topProducts": topSales(products, 10, false), "topRevenueProducts": topSales(products, 5, true),
		"extraItems": topSales(extras, 20, true), "extraRevenue": roundMoney(extraRevenue), "extraQty": extraQty,
	})
}

// GET /sales/daily?days=7 — дневные агрегаты (выручка/прибыль/чеки) за последние N дней
// по рабочему дню точки. Для спарклайна и дельты «сегодня vs вчера» на главной —
// один вызов вместо N. Возвращает только дни, где были продажи; фронт заполняет пропуски.
func getSalesDaily(c *gin.Context) {
	accID := accountID(c)
	off, err := dayOffset(db, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}

	days := 7
	if q := c.Query("days"); q != "" {
		if n, err := strconv.Atoi(q); err == nil && n > 0 {
			days = n
		}
	}
	if days > 62 {
		days = 62
	}
	back := fmt.Sprintf(",'-%d days'", days-1)

	rows, err := db.Query(`
		SELECT date(s.created_at,'localtime'`+off+`) d, SUM(ROUND(s.total*100))/100.0,
		       COUNT(*), SUM(IFNULL((SELECT SUM(si.cost*si.qty) FROM sale_items si WHERE si.sale_id=s.id),0))
		FROM active_sales s
		WHERE s.account_id=? AND date(s.created_at,'localtime'`+off+`) >= date('now','localtime'`+off+back+`)
		GROUP BY d ORDER BY d`, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить продажи по дням"})
		return
	}
	defer rows.Close()
	out := []gin.H{}
	for rows.Next() {
		var day string
		var count int
		var revenue, cost float64
		if err := rows.Scan(&day, &revenue, &count, &cost); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать итоги дня"})
			return
		}
		out = append(out, gin.H{"date": day, "revenue": revenue, "salesCount": count, "profit": roundMoney(revenue - roundMoney(cost))})
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать продажи по дням"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"days": out})
}
