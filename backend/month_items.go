package main

import (
	"database/sql"
	"errors"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

func getSaleItems(saleID int) []SaleItem {
	rows, err := db.Query(`
		SELECT product_id, name, type, qty, price, IFNULL(cost, 0), total, IFNULL(is_extra, 0)
		FROM sale_items
		WHERE sale_id = ?
		ORDER BY id
	`, saleID)

	if err != nil {
		return []SaleItem{}
	}
	defer rows.Close()

	items := []SaleItem{}

	for rows.Next() {
		var item SaleItem
		var isExtra int
		if err := rows.Scan(&item.ProductID, &item.Name, &item.Type, &item.Qty, &item.Price, &item.Cost, &item.Total, &isExtra); err == nil {
			item.IsExtra = isExtra == 1
			items = append(items, item)
		}
	}

	return items
}

func saleFolderName(itemType string) string {
	if normalizeType(itemType) == "drink" {
		return "Напитки"
	}
	return "Еда"
}

func increaseMonthItem(accountID int, item SaleItem) {
	folderID := ensureFolder(accountID, saleFolderName(item.Type))
	month := time.Now().Format("2006-01")
	monthID := ensureMonth(folderID, month)

	var itemID int
	var oldQty float64

	err := db.QueryRow(`
		SELECT id, qty
		FROM items
		WHERE folder_id = ? AND month_id = ? AND lower(name) = lower(?)
	`, folderID, monthID, item.Name).Scan(&itemID, &oldQty)

	if err == sql.ErrNoRows {
		db.Exec(`
			INSERT INTO items(folder_id, month_id, name, cost, price, qty)
			VALUES(?, ?, ?, ?, ?, ?)
		`, folderID, monthID, item.Name, item.Cost, item.Price, item.Qty)
		return
	}

	if err == nil {
		db.Exec(`
			UPDATE items
			SET qty = ?, price = ?, cost = ?
			WHERE id = ?
		`, oldQty+item.Qty, item.Price, item.Cost, itemID)
	}
}

// Для всех строк одной продажи используем время чека и начало рабочего дня
// точки. Настройки читаем через ту же транзакцию (у SQLite одно соединение).
func saleLedgerMonth(tx *sql.Tx, accountID int, now string) (string, error) {
	at, err := time.Parse(time.RFC3339, now)
	if err != nil {
		return "", err
	}
	var hour int
	err = tx.QueryRow("SELECT IFNULL(day_start_hour,0) FROM account_settings WHERE account_id=?", accountID).Scan(&hour)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if hour < 0 || hour > 23 {
		hour = 0
	}
	return at.Local().Add(-time.Duration(hour) * time.Hour).Format("2006-01"), nil
}

func increaseMonthItemTx(tx *sql.Tx, accountID int, item SaleItem, month, now string) error {
	_, err := increaseMonthItemIDTx(tx, accountID, item, month, now)
	return err
}

// Сохраняем в продаже точную строку месяца: название в справочнике не уникально.
func increaseMonthItemIDTx(tx *sql.Tx, accountID int, item SaleItem, month, now string) (int64, error) {
	folderID, err := ensureFolderTx(tx, accountID, saleFolderName(item.Type), now)
	if err != nil {
		return 0, err
	}
	monthID, err := ensureMonthTx(tx, folderID, month, now)
	if err != nil {
		return 0, err
	}

	netPrice := item.NetTotal / item.Qty

	var itemID int64
	var oldQty, oldPrice, oldCost float64
	err = tx.QueryRow(`
		SELECT id, qty, price, cost
		FROM items
		WHERE folder_id = ? AND month_id = ? AND lower(name) = lower(?)
	`, folderID, monthID, item.Name).Scan(&itemID, &oldQty, &oldPrice, &oldCost)

	if err == sql.ErrNoRows {
		result, err := tx.Exec(`
			INSERT INTO items(folder_id, month_id, name, cost, price, qty)
			VALUES(?, ?, ?, ?, ?, ?)
		`, folderID, monthID, item.Name, item.Cost, netPrice, item.Qty)
		if err != nil {
			return 0, err
		}
		return result.LastInsertId()
	}

	if err != nil {
		return 0, err
	}

	newQty := oldQty + item.Qty
	if newQty <= 0 {
		// защита от деления на ноль
		_, err = tx.Exec(`UPDATE items SET qty = ?, price = ?, cost = ? WHERE id = ?`, item.Qty, netPrice, item.Cost, itemID)
		return itemID, err
	}
	// средневзвешенные чистая цена и себестоимость: price*qty даёт точную сумму денег
	newPrice := (oldQty*oldPrice + item.Qty*netPrice) / newQty
	newCost := (oldQty*oldCost + item.Qty*item.Cost) / newQty
	_, err = tx.Exec(`
		UPDATE items
		SET qty = ?, price = ?, cost = ?
		WHERE id = ?
	`, newQty, newPrice, newCost, itemID)
	return itemID, err
}

// reverseSaleLedgerTx убирает из средневзвешенных значений ровно тот вклад,
// который был внесён при продаже. Для неоднозначных или изменённых строк
// оставляем исходные значения и сообщаем владельцу о необходимости сверки.
func reverseSaleLedgerTx(tx *sql.Tx, accountID, saleID int, now, ledgerMonth string) (bool, error) {
	if ledgerMonth == "" {
		month, err := saleLedgerMonth(tx, accountID, now)
		var badDate *time.ParseError
		if errors.As(err, &badDate) {
			return true, nil
		}
		if err != nil {
			return false, err
		}
		ledgerMonth = month
	}

	rows, err := tx.Query(`
		SELECT IFNULL(s.total,0), IFNULL(si.name,''), IFNULL(si.type,''), IFNULL(si.qty,0),
		       IFNULL(si.cost,0), IFNULL(si.total,0), si.net_total, si.ledger_item_id
		FROM sales s JOIN sale_items si ON si.sale_id=s.id
		WHERE s.account_id=? AND s.id=? ORDER BY si.id`, accountID, saleID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	type reference struct {
		net sql.NullFloat64
		id  sql.NullInt64
	}
	var refs []reference
	var sale Sale
	legacyNet := false
	for rows.Next() {
		var line SaleItem
		var ref reference
		if err := rows.Scan(&sale.Total, &line.Name, &line.Type, &line.Qty, &line.Cost, &line.Total, &ref.net, &ref.id); err != nil {
			return false, err
		}
		sale.Items = append(sale.Items, line)
		refs = append(refs, ref)
		legacyNet = legacyNet || !ref.net.Valid
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	// У старых чеков нет net_total. Для них повторяем распределение скидки
	// в исходном порядке строк, включая позиции с нулевой ценой и дополнения.
	if legacyNet {
		allocateSaleRevenue(&sale)
	}
	type contribution struct{ qty, revenue, cost float64 }
	parts := make(map[int64]contribution)
	review := len(refs) == 0
	for n, ref := range refs {
		line := sale.Items[n]
		if ref.net.Valid {
			line.NetTotal = ref.net.Float64
		}
		// Только старые строки без ссылки разрешено искать по названию.
		query := `SELECT CASE WHEN COUNT(*)=1 THEN MAX(i.id) ELSE 0 END
			FROM items i JOIN folders f ON f.id=i.folder_id
			JOIN months m ON m.id=i.month_id AND m.folder_id=f.id
			WHERE f.account_id=? AND lower(f.name)=lower(?) AND m.month=? AND lower(i.name)=lower(?)`
		args := []any{accountID, saleFolderName(line.Type), ledgerMonth, line.Name}
		if ref.id.Valid {
			query += " AND i.id=?"
			args = append(args, ref.id.Int64)
		}
		var id int64
		if err := tx.QueryRow(query, args...).Scan(&id); err != nil {
			return false, err
		}
		if id == 0 || line.Name == "" || line.Qty <= 0 || line.Cost < 0 || line.NetTotal < 0 {
			review = true
			continue
		}
		part := parts[id]
		part.qty += line.Qty
		part.revenue += line.NetTotal
		part.cost += line.Cost * line.Qty
		parts[id] = part
	}
	for id, part := range parts {
		var qty, price, cost float64
		if err := tx.QueryRow("SELECT qty, price, cost FROM items WHERE id=?", id).Scan(&qty, &price, &cost); err != nil {
			return false, err
		}
		left := ledgerDifference(qty, part.qty)
		revenue := ledgerDifference(qty*price, part.revenue)
		value := ledgerDifference(qty*cost, part.cost)
		if left < 0 || revenue < 0 || value < 0 || (left == 0 && (revenue != 0 || value != 0)) {
			review = true
			continue
		}
		// Справочник месяца может содержать вручную добавленные позиции без продаж.
		if left > 0 {
			price, cost = revenue/left, value/left
		}
		if _, err := tx.Exec("UPDATE items SET qty=?, price=?, cost=? WHERE id=?", left, price, cost, id); err != nil {
			return false, err
		}
	}
	return review, nil
}

// Доли единицы и себестоимость не округляем до копеек. Убираем лишь шум
// вычислений с плавающей точкой при отмене последней продажи.
func ledgerDifference(total, part float64) float64 {
	diff := total - part
	if math.Abs(diff) <= math.Min(1e-7, 1e-12*math.Abs(total)) {
		return 0
	}
	return diff
}

func ensureFolderTx(tx *sql.Tx, accountID int, name string, now string) (int, error) {
	var id int

	err := tx.QueryRow(`
		SELECT id
		FROM folders
		WHERE account_id = ? AND lower(name) = lower(?)
	`, accountID, name).Scan(&id)

	if err == nil {
		return id, nil
	}
	if err != sql.ErrNoRows {
		return 0, err
	}

	res, err := tx.Exec(`
		INSERT INTO folders(account_id, name, created_at)
		VALUES(?, ?, ?)
	`, accountID, name, now)
	if err != nil {
		return 0, err
	}
	newID, _ := res.LastInsertId()
	return int(newID), nil
}

func ensureMonthTx(tx *sql.Tx, folderID int, month string, now string) (int, error) {
	var id int

	err := tx.QueryRow(`
		SELECT id
		FROM months
		WHERE folder_id = ? AND month = ?
	`, folderID, month).Scan(&id)

	if err == nil {
		return id, nil
	}
	if err != sql.ErrNoRows {
		return 0, err
	}

	res, err := tx.Exec(`
		INSERT INTO months(folder_id, month, created_at)
		VALUES(?, ?, ?)
	`, folderID, month, now)
	if err != nil {
		return 0, err
	}
	newID, _ := res.LastInsertId()
	return int(newID), nil
}

func ensureFolder(accountID int, name string) int {
	var id int

	err := db.QueryRow(`
		SELECT id
		FROM folders
		WHERE account_id = ? AND lower(name) = lower(?)
	`, accountID, name).Scan(&id)

	if err == nil {
		return id
	}

	res, _ := db.Exec(`
		INSERT INTO folders(account_id, name, created_at)
		VALUES(?, ?, ?)
	`, accountID, name, time.Now().Format(time.RFC3339))

	newID, _ := res.LastInsertId()
	return int(newID)
}

func ensureMonth(folderID int, month string) int {
	var id int

	err := db.QueryRow(`
		SELECT id
		FROM months
		WHERE folder_id = ? AND month = ?
	`, folderID, month).Scan(&id)

	if err == nil {
		return id
	}

	res, _ := db.Exec(`
		INSERT INTO months(folder_id, month, created_at)
		VALUES(?, ?, ?)
	`, folderID, month, time.Now().Format(time.RFC3339))

	newID, _ := res.LastInsertId()
	return int(newID)
}

func getGlobalExpenses(c *gin.Context) {
	rows, err := db.Query(`
		SELECT 
			g.id,
			g.account_id,
			IFNULL(g.employee_id, 0),
			IFNULL(e.name, ''),
			g.category,
			g.type,
			g.name,
			g.amount,
			g.comment,
			IFNULL(g.payment_source, 'cash'),
			g.created_at,
			CASE WHEN IFNULL(g.photo_path,'') <> '' THEN 1 ELSE 0 END
		FROM global_expenses g
		LEFT JOIN employees e ON e.id = g.employee_id AND e.account_id = g.account_id
		WHERE g.account_id = ?
		ORDER BY g.id DESC
	`, accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []GlobalExpense{}

	for rows.Next() {
		var e GlobalExpense
		var hasPhoto int
		if err := rows.Scan(&e.ID, &e.AccountID, &e.EmployeeID, &e.EmployeeName, &e.Category, &e.Type, &e.Name, &e.Amount, &e.Comment, &e.PaymentSource, &e.CreatedAt, &hasPhoto); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		e.HasPhoto = hasPhoto == 1
		list = append(list, e)
	}

	c.JSON(http.StatusOK, list)
}

func createGlobalExpense(c *gin.Context) {
	var e GlobalExpense

	if err := c.ShouldBindJSON(&e); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	e.AccountID = accountID(c)
	e.Amount = roundMoney(e.Amount)
	if e.Amount <= 0 || !validCashAmount(e.Amount) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Сумма расхода должна быть не меньше копейки"})
		return
	}

	// Источник оплаты: cash (из кассы) | card (с карты) | owner (личные деньги владельца).
	if e.PaymentSource != "cash" && e.PaymentSource != "card" && e.PaymentSource != "owner" {
		e.PaymentSource = "cash"
	}

	e.CreatedAt = time.Now().Format(time.RFC3339)
	if err := insertGlobalExpense(db, &e); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, e)
}

func insertGlobalExpense(q interface {
	Exec(string, ...any) (sql.Result, error)
}, e *GlobalExpense) error {
	res, err := q.Exec(`
		INSERT INTO global_expenses(account_id, employee_id, category, type, name, amount, comment, payment_source, purchase_ref, created_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, e.AccountID, e.EmployeeID, e.Category, e.Type, e.Name, e.Amount, e.Comment, e.PaymentSource, strings.TrimSpace(e.PurchaseRef), e.CreatedAt)

	if err != nil {
		return err
	}
	id, err := res.LastInsertId()
	e.ID = int(id)
	return err
}

func deleteGlobalExpense(c *gin.Context) {
	accID := accountID(c)
	// Сначала удалим файл фото (если был), потом строку — иначе путь потеряется.
	removeExpensePhotoFile(accID, c.Param("id"))
	_, err := db.Exec(`DELETE FROM global_expenses WHERE id = ? AND account_id = ?`, c.Param("id"), accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.Status(http.StatusOK)
}

func getExpenses(c *gin.Context) {
	rows, err := db.Query(`
		SELECT e.id, e.folder_id, e.month_id, e.category, e.type, e.sub_type, e.name, e.qty, e.price, e.amount, e.comment
		FROM expenses e
		JOIN folders f ON f.id = e.folder_id
		WHERE e.folder_id = ? AND e.month_id = ? AND f.account_id = ? AND IFNULL(e.account_id, f.account_id) = f.account_id
		ORDER BY e.id DESC
	`, c.Param("folderId"), c.Param("monthId"), accountID(c))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Expense{}

	for rows.Next() {
		var e Expense
		if err := rows.Scan(&e.ID, &e.FolderID, &e.MonthID, &e.Category, &e.Type, &e.SubType, &e.Name, &e.Qty, &e.Price, &e.Amount, &e.Comment); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		list = append(list, e)
	}

	c.JSON(http.StatusOK, list)
}

func addExpense(c *gin.Context) {
	var e Expense

	if err := c.ShouldBindJSON(&e); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if e.FolderID == 0 || e.MonthID == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "folderId and monthId required"})
		return
	}

	accID := accountID(c)
	var ok int
	if err := db.QueryRow(`
		SELECT COUNT(*)
		FROM folders f
		JOIN months m ON m.folder_id = f.id
		WHERE f.id = ? AND m.id = ? AND f.account_id = ?
	`, e.FolderID, e.MonthID, accID).Scan(&ok); err != nil || ok == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Папка или месяц не найдены для этого аккаунта"})
		return
	}

	if e.Amount == 0 {
		e.Amount = e.Qty * e.Price
	}
	e.Amount = roundMoney(e.Amount)
	if e.Amount <= 0 || !validCashAmount(e.Amount) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Сумма расхода должна быть не меньше копейки"})
		return
	}

	res, err := db.Exec(`
		INSERT INTO expenses(account_id, folder_id, month_id, category, type, sub_type, name, qty, price, amount, comment)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, accID, e.FolderID, e.MonthID, e.Category, e.Type, e.SubType, e.Name, e.Qty, e.Price, e.Amount, e.Comment)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	id, _ := res.LastInsertId()
	e.ID = int(id)

	c.JSON(http.StatusOK, e)
}

func deleteExpense(c *gin.Context) {
	_, err := db.Exec(`
		DELETE FROM expenses
		WHERE id = ?
		  AND account_id = ?
	`, c.Param("id"), accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.Status(http.StatusOK)
}

func getFolders(c *gin.Context) {
	rows, err := db.Query(`
		SELECT id, account_id, name
		FROM folders
		WHERE account_id = ?
		ORDER BY id DESC
	`, accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Folder{}

	for rows.Next() {
		var f Folder
		if err := rows.Scan(&f.ID, &f.AccountID, &f.Name); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		list = append(list, f)
	}

	c.JSON(http.StatusOK, list)
}

func createFolder(c *gin.Context) {
	var f Folder

	if err := c.ShouldBindJSON(&f); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	f.AccountID = accountID(c)

	f.Name = strings.TrimSpace(f.Name)
	if f.Name == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "folder name required"})
		return
	}

	res, err := db.Exec(`
		INSERT INTO folders(account_id, name, created_at)
		VALUES(?, ?, ?)
	`, f.AccountID, f.Name, time.Now().Format(time.RFC3339))

	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "folder already exists"})
		return
	}

	id, _ := res.LastInsertId()
	f.ID = int(id)

	c.JSON(http.StatusOK, f)
}

func getMonths(c *gin.Context) {
	rows, err := db.Query(`
		SELECT m.id, m.folder_id, m.month
		FROM months m
		JOIN folders f ON f.id = m.folder_id
		WHERE m.folder_id = ? AND f.account_id = ?
		ORDER BY m.month DESC
	`, c.Param("folderId"), accountID(c))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Month{}

	for rows.Next() {
		var m Month
		if err := rows.Scan(&m.ID, &m.FolderID, &m.Month); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		list = append(list, m)
	}

	c.JSON(http.StatusOK, list)
}

func createMonth(c *gin.Context) {
	var req struct {
		FolderID    int    `json:"folderId"`
		Month       string `json:"month"`
		FromMonthID int    `json:"fromMonthId"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if req.FolderID == 0 || req.Month == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "folderId and month required"})
		return
	}

	if !folderOwnedBy(req.FolderID, accountID(c)) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Папка не найдена для этого аккаунта"})
		return
	}

	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось создать месяц"})
		return
	}
	defer tx.Rollback()
	res, err := tx.Exec(`
		INSERT INTO months(folder_id, month, created_at)
		VALUES(?, ?, ?) ON CONFLICT(folder_id,month) DO NOTHING
	`, req.FolderID, req.Month, time.Now().Format(time.RFC3339))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось создать месяц"})
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Этот месяц уже существует"})
		return
	}
	newMonthID, err := res.LastInsertId()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось создать месяц"})
		return
	}
	if req.FromMonthID != 0 {
		if err := copyItemsTx(tx, req.FolderID, req.FromMonthID, int(newMonthID), false); err != nil {
			monthCopyError(c, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить месяц"})
		return
	}

	c.JSON(http.StatusOK, Month{
		ID:       int(newMonthID),
		FolderID: req.FolderID,
		Month:    req.Month,
	})
}

func copyItemsToMonth(c *gin.Context) {
	var req struct {
		FolderID     int  `json:"folderId"`
		FromMonthID  int  `json:"fromMonthId"`
		ToMonthID    int  `json:"toMonthId"`
		DeleteBefore bool `json:"deleteBefore"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if req.FolderID == 0 || req.FromMonthID == 0 || req.ToMonthID == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "folderId, fromMonthId and toMonthId required"})
		return
	}

	if !folderOwnedBy(req.FolderID, accountID(c)) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Папка не найдена для этого аккаунта"})
		return
	}
	tx, err := db.Begin()
	if err != nil {
		monthCopyError(c, err)
		return
	}
	defer tx.Rollback()
	if err := copyItemsTx(tx, req.FolderID, req.FromMonthID, req.ToMonthID, req.DeleteBefore); err != nil {
		monthCopyError(c, err)
		return
	}
	if err := tx.Commit(); err != nil {
		monthCopyError(c, err)
		return
	}
	c.Status(http.StatusOK)
}

var errMonthSource = errors.New("Выберите два разных месяца из одной папки")
var errEmptyMonth = errors.New("Нельзя заменить позиции данными из пустого месяца")

func monthCopyError(c *gin.Context, err error) {
	if errors.Is(err, errMonthSource) || errors.Is(err, errEmptyMonth) {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось скопировать позиции месяца"})
}

// Проверка обоих месяцев, очистка и перенос должны завершиться вместе.
// Переносим только справочник, количество продаж остаётся в исходном месяце.
func copyItemsTx(tx *sql.Tx, folderID, fromMonthID, toMonthID int, replace bool) error {
	var months int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM months WHERE folder_id=? AND id IN (?,?)`,
		folderID, fromMonthID, toMonthID).Scan(&months); err != nil {
		return err
	}
	if months != 2 {
		return errMonthSource
	}
	if replace {
		if _, err := tx.Exec(`DELETE FROM items WHERE folder_id=? AND month_id=?`, folderID, toMonthID); err != nil {
			return err
		}
	}
	res, err := tx.Exec(`
		INSERT INTO items(folder_id, month_id, name, cost, price, qty)
		SELECT folder_id, ?, name, cost, price, 0
		FROM items WHERE folder_id=? AND month_id=? ORDER BY id
	`, toMonthID, folderID, fromMonthID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if replace && n == 0 {
		return errEmptyMonth
	}
	return nil
}

func getItems(c *gin.Context) {
	rows, err := db.Query(`
		SELECT i.id, i.folder_id, i.month_id, i.name, i.cost, i.price, i.qty
		FROM items i
		JOIN folders f ON f.id = i.folder_id
		WHERE i.month_id = ? AND f.account_id = ?
		ORDER BY i.id
	`, c.Param("monthId"), accountID(c))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Item{}

	for rows.Next() {
		var i Item
		if err := rows.Scan(&i.ID, &i.FolderID, &i.MonthID, &i.Name, &i.Cost, &i.Price, &i.Qty); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		list = append(list, i)
	}

	c.JSON(http.StatusOK, list)
}

// folderOwnedBy — папка принадлежит аккаунту (скоуп, чтобы операции не трогали чужие данные).
func folderOwnedBy(folderID, accID int) bool {
	var n int
	_ = db.QueryRow(`SELECT COUNT(*) FROM folders WHERE id = ? AND account_id = ?`, folderID, accID).Scan(&n)
	return n > 0
}

func addItem(c *gin.Context) {
	var i Item

	if err := c.ShouldBindJSON(&i); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if i.FolderID == 0 || i.MonthID == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "folderId and monthId required"})
		return
	}

	// Скоуп: папка и месяц должны принадлежать аккаунту (иначе вставка в чужой леджер).
	var own int
	if err := db.QueryRow(`
		SELECT COUNT(*) FROM folders f JOIN months m ON m.folder_id = f.id
		WHERE f.id = ? AND m.id = ? AND f.account_id = ?
	`, i.FolderID, i.MonthID, accountID(c)).Scan(&own); err != nil || own == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Папка или месяц не найдены для этого аккаунта"})
		return
	}

	res, err := db.Exec(`
		INSERT INTO items(folder_id, month_id, name, cost, price, qty)
		VALUES(?, ?, ?, ?, ?, ?)
	`, i.FolderID, i.MonthID, i.Name, i.Cost, i.Price, i.Qty)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	id, _ := res.LastInsertId()
	i.ID = int(id)

	c.JSON(http.StatusOK, i)
}

func updateItem(c *gin.Context) {
	var i Item

	if err := c.ShouldBindJSON(&i); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// Скоуп по владельцу папки — иначе любой авторизованный пользователь мог бы
	// править чужие позиции по id (IDOR).
	_, err := db.Exec(`
		UPDATE items
		SET name = ?, cost = ?, price = ?, qty = ?
		WHERE id = ? AND folder_id IN (SELECT id FROM folders WHERE account_id = ?)
	`, i.Name, i.Cost, i.Price, i.Qty, c.Param("id"), accountID(c))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.Status(http.StatusOK)
}

func deleteItem(c *gin.Context) {
	// Скоуп по владельцу папки (IDOR-защита).
	_, err := db.Exec(`DELETE FROM items WHERE id = ? AND folder_id IN (SELECT id FROM folders WHERE account_id = ?)`, c.Param("id"), accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.Status(http.StatusOK)
}
