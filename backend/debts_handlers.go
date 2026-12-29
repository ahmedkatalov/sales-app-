package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// Для всех экранов и записи погашений считаем один остаток. Старые продажи
// могли храниться с долями копейки, поэтому округляем каждую строку отдельно.
const debtBalanceSQL = `(
	IFNULL((SELECT SUM(ROUND(ROUND(d.amount,2)*100)) FROM debts d WHERE d.customer_id=dc.id AND d.account_id=dc.account_id AND d.status='open'), 0)
	- IFNULL((SELECT SUM(ROUND(ROUND(p.amount,2)*100)) FROM debt_payments p WHERE p.customer_id=dc.id AND p.account_id=dc.account_id), 0))/100.0`

func ensureDebtCustomerTx(tx *sql.Tx, accountID int, name string, now string) (int, error) {
	clean := strings.TrimSpace(name)
	// SQLite lower() без ICU не приводит кириллицу к нижнему регистру.
	// При существующих одноимённых записях предпочитаем точное совпадение.
	rows, err := tx.Query(`SELECT id, name FROM debt_customers WHERE account_id=? ORDER BY id DESC`, accountID)
	if err != nil {
		return 0, err
	}
	var id int
	for rows.Next() {
		var candidate int
		var existing string
		if err := rows.Scan(&candidate, &existing); err != nil {
			rows.Close()
			return 0, err
		}
		if clean == existing {
			id = candidate
			break
		}
		if id == 0 && strings.EqualFold(clean, existing) {
			id = candidate
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if id != 0 {
		_, err := tx.Exec(`UPDATE debt_customers SET archived=0 WHERE id=? AND account_id=?`, id, accountID)
		return id, err
	}
	res, err := tx.Exec(`INSERT INTO debt_customers(account_id, name, created_at) VALUES(?, ?, ?)`, accountID, clean, now)
	if err != nil {
		return 0, err
	}
	newID, _ := res.LastInsertId()
	return int(newID), nil
}

func getDebtCustomers(c *gin.Context) {
	accountID := accountID(c)
	// Остаток = открытые долги − платежи (частичные погашения). Подзапросы, а не
	// LEFT JOIN обеих таблиц — иначе строки размножатся и суммы задвоятся.
	rows, err := db.Query(`SELECT dc.id, dc.account_id, dc.name, IFNULL(dc.created_at, ''), `+debtBalanceSQL+`, IFNULL(dc.archived,0)
		FROM debt_customers dc WHERE dc.account_id = ? ORDER BY dc.name`, accountID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	list := []DebtCustomer{}
	for rows.Next() {
		var x DebtCustomer
		var archived int
		if err := rows.Scan(&x.ID, &x.AccountID, &x.Name, &x.CreatedAt, &x.DebtTotal, &archived); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		// «Убранного» клиента показываем только если у него снова есть долг.
		if archived == 1 && x.DebtTotal <= 0 {
			continue
		}
		if x.DebtTotal < 0 {
			x.DebtTotal = 0
		}
		list = append(list, x)
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, list)
}

// GET /debt-payments — журнал погашений долгов (для истории и отмены).
func getDebtPayments(c *gin.Context) {
	accID := accountID(c)
	rows, err := db.Query(`SELECT id, account_id, customer_id, ROUND(amount, 2), IFNULL(method,'cash'), IFNULL(note,''), IFNULL(created_by,''), IFNULL(created_at,'') FROM debt_payments WHERE account_id=? AND customer_id NOT IN (SELECT id FROM debt_customers WHERE account_id=? AND IFNULL(archived,0)=1) ORDER BY id DESC`, accID, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	list := []DebtPayment{}
	for rows.Next() {
		var x DebtPayment
		if err := rows.Scan(&x.ID, &x.AccountID, &x.CustomerID, &x.Amount, &x.Method, &x.Note, &x.CreatedBy, &x.CreatedAt); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		list = append(list, x)
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, list)
}

// POST /debt-payments — записать погашение долга клиента (частичное/полное),
// наличными или переводом, на выбранную дату. Наличные попадают в кассу.
func createDebtPayment(c *gin.Context) {
	accID := accountID(c)
	var req struct {
		CustomerID        int      `json:"customerId"`
		ExpectedRemaining *float64 `json:"expectedRemaining"`
		Amount            float64  `json:"amount"`
		Method            string   `json:"method"`
		Note              string   `json:"note"`
		Date              string   `json:"date"`
		By                string   `json:"by"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.CustomerID <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Не указан клиент"})
		return
	}
	if req.Amount <= 0 || !validCashAmount(req.Amount) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите сумму больше нуля с точностью до копейки"})
		return
	}
	method := strings.ToLower(strings.TrimSpace(req.Method))
	if method == "" {
		method = "cash"
	}
	if method != "cash" && method != "transfer" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите способ погашения долга"})
		return
	}
	createdAt, err := cashEntryTime(accID, req.Date)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	// Чтение остатка и вставка платежа — в одной транзакции, иначе два
	// одновременных погашения оба пройдут проверку и переплатят долг (TOCTOU).
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var outstanding float64
	err = tx.QueryRow(`SELECT `+debtBalanceSQL+` FROM debt_customers dc WHERE dc.account_id=? AND dc.id=?`, accID, req.CustomerID).Scan(&outstanding)
	if err == sql.ErrNoRows {
		c.JSON(http.StatusNotFound, gin.H{"error": "Клиент не найден"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if req.ExpectedRemaining != nil && *req.ExpectedRemaining != outstanding {
		c.JSON(http.StatusConflict, gin.H{"error": "Остаток изменился. Обновите список долгов и проверьте историю платежей."})
		return
	}
	if outstanding <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Долг уже погашен"})
		return
	}
	if req.Amount > outstanding {
		c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("Сумма больше остатка долга (%.2f ₽)", outstanding)})
		return
	}
	res, err := tx.Exec(`INSERT INTO debt_payments(account_id, customer_id, amount, method, note, created_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)`,
		accID, req.CustomerID, req.Amount, method, strings.TrimSpace(req.Note), strings.TrimSpace(req.By), createdAt)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	id, _ := res.LastInsertId()
	c.JSON(http.StatusOK, gin.H{"ok": true, "id": id})
}

// DELETE /debt-payments/:id — отменить погашение (безопасно: удаляем строку
// платежа, долг снова становится открытым на эту сумму, касса откатывается).
func deleteDebtPayment(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var customerID int
	err = tx.QueryRow(`DELETE FROM debt_payments WHERE id=? AND account_id=? RETURNING customer_id`, id, accID).Scan(&customerID)
	if err == sql.ErrNoRows {
		c.JSON(http.StatusNotFound, gin.H{"error": "Погашение не найдено"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`UPDATE debt_customers AS dc SET archived=0 WHERE id=? AND account_id=? AND archived=1 AND `+debtBalanceSQL+`>0`, customerID, accID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func getDebts(c *gin.Context) {
	accountID := accountID(c)
	rows, err := db.Query(`SELECT d.id, d.account_id, d.customer_id, IFNULL(dc.name,''), d.sale_id,
		ROUND(d.amount, 2), d.status, IFNULL(d.created_at,''), IFNULL(d.paid_at,''),
		IFNULL(si.id,0), IFNULL(si.product_id,0), IFNULL(si.name,''), IFNULL(si.type,''), IFNULL(si.qty,0),
		IFNULL(si.price,0), IFNULL(si.cost,0), IFNULL(si.total,0), IFNULL(si.is_extra,0)
		FROM debts d LEFT JOIN debt_customers dc ON dc.id=d.customer_id AND dc.account_id=d.account_id
		LEFT JOIN active_sales s ON s.id=d.sale_id AND s.account_id=d.account_id
		LEFT JOIN sale_items si ON si.sale_id=s.id
		WHERE d.account_id=? AND IFNULL(d.status,'')!='voided' AND IFNULL(dc.archived,0)=0 ORDER BY d.id DESC, si.id`, accountID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	list := []DebtRecord{}
	for rows.Next() {
		var x DebtRecord
		var item SaleItem
		var itemID, extra int
		if err := rows.Scan(&x.ID, &x.AccountID, &x.CustomerID, &x.CustomerName, &x.SaleID, &x.Amount, &x.Status, &x.CreatedAt, &x.PaidAt,
			&itemID, &item.ProductID, &item.Name, &item.Type, &item.Qty, &item.Price, &item.Cost, &item.Total, &extra); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if len(list) == 0 || list[len(list)-1].ID != x.ID {
			x.Items = []SaleItem{}
			list = append(list, x)
		}
		if itemID != 0 {
			item.IsExtra = extra == 1
			row := &list[len(list)-1]
			row.Items = append(row.Items, item)
		}
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	for i := range list {
		sale := Sale{Items: list[i].Items, Total: list[i].Amount}
		allocateSaleRevenue(&sale)
	}
	c.JSON(http.StatusOK, list)
}

// POST /debts/:id/close — быстрое «оплатил эту строку»: записывает наличное
// погашение на сумму строки (с обрезкой по остатку клиента). Не переводит строку
// в 'paid' — единый источник правды теперь журнал debt_payments.
func closeDebt(c *gin.Context) {
	id, _ := strconv.Atoi(c.Param("id"))
	accID := accountID(c)
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	var customerID int
	var pay float64
	err = tx.QueryRow(`SELECT debt.customer_id, MIN(ROUND(debt.amount, 2), `+debtBalanceSQL+`)
		FROM debts debt JOIN debt_customers dc ON dc.id=debt.customer_id AND dc.account_id=debt.account_id
		WHERE debt.id=? AND debt.account_id=? AND debt.status='open'`, id, accID).Scan(&customerID, &pay)
	if err == sql.ErrNoRows {
		c.JSON(http.StatusNotFound, gin.H{"error": "Открытый долг не найден"})
		return
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if pay <= 0 {
		c.JSON(http.StatusOK, gin.H{"ok": true})
		return
	}
	if _, err := tx.Exec(`INSERT INTO debt_payments(account_id, customer_id, amount, method, note, created_by, created_at) VALUES(?, ?, ?, 'cash', '', '', ?)`,
		accID, customerID, pay, time.Now().Format(time.RFC3339)); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// DELETE /debts/history — «убрать погашенных»: прячем полностью закрытых клиентов
// (остаток ≤ 0) из списка долгов. НЕ удаляем платежи/долги — иначе из кассы и
// финотчёта пропали бы реальные приходы наличных. Новый долг вернёт клиента (см.
// ensureDebtCustomerTx, снимает archived). Одним UPDATE — без вложенных Exec.
func clearDebtHistory(c *gin.Context) {
	accID := accountID(c)
	if _, err := db.Exec(`UPDATE debt_customers AS dc SET archived=1 WHERE dc.account_id=? AND `+debtBalanceSQL+` <= 0`, accID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}
