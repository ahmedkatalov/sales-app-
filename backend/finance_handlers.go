package main

import (
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// Расчёты с владельцем (леджер).
//   contribution — владелец внёс личные деньги в кассу: +касса, +долг перед владельцем
//   reimbursement — бизнес вернул владельцу из кассы:   −касса, −долг перед владельцем
//   withdrawal   — владелец изъял прибыль из кассы:      −касса, долг не меняется
//
// «Долг перед владельцем» = расходы из личных денег владельца (global_expenses.payment_source='owner')
//                           + вклады − возвраты.

func ownerKindValid(k string) bool {
	return k == "contribution" || k == "reimbursement" || k == "withdrawal"
}

type openingBalances struct {
	AsOfDate       string  `json:"asOfDate"`
	Cash           float64 `json:"cash"`
	Bank           float64 `json:"bank"`
	OwedToOwner    float64 `json:"owedToOwner"`
	InventoryValue float64 `json:"inventoryValue"`
	CustomerDebts  float64 `json:"customerDebts"`
	SupplierDebts  float64 `json:"supplierDebts"`
	Revenue        float64 `json:"revenue"`
	Expenses       float64 `json:"expenses"`
	Note           string  `json:"note"`
	UpdatedAt      string  `json:"updatedAt"`
	IsSet          bool    `json:"isSet"`
}

func readOpeningBalances(q interface{ QueryRow(string, ...any) *sql.Row }, accID int) (b openingBalances, err error) {
	err = q.QueryRow(`SELECT IFNULL(as_of_date,''), IFNULL(cash,0), IFNULL(bank,0), IFNULL(owed_to_owner,0),
		IFNULL(inventory_value,0), IFNULL(customer_debts,0), IFNULL(supplier_debts,0),
		IFNULL(revenue,0), IFNULL(expenses,0), IFNULL(note,''), IFNULL(updated_at,'')
		FROM opening_balances WHERE account_id=?`, accID).Scan(
		&b.AsOfDate, &b.Cash, &b.Bank, &b.OwedToOwner, &b.InventoryValue,
		&b.CustomerDebts, &b.SupplierDebts, &b.Revenue, &b.Expenses, &b.Note, &b.UpdatedAt)
	if err == sql.ErrNoRows {
		return b, nil
	}
	b.IsSet = err == nil
	return b, err
}

func validReportPeriod(from, to string) bool {
	for _, d := range []string{from, to} {
		if d != "" {
			if _, err := time.Parse("2006-01-02", d); err != nil {
				return false
			}
		}
	}
	return from == "" || to == "" || from <= to
}

type moneyFlow struct {
	salesCash, salesCard, salesDebt            float64
	paidCash, paidCard                         float64
	contributions, reimbursements, withdrawals float64
	manualIn, manualOut                        float64
	expenseCash, expenseCard, expenseOwner     float64
	purchaseCash, purchaseCard, purchaseOwner  float64
}

func (f moneyFlow) netCash() float64 {
	return roundMoney(f.salesCash + f.paidCash + f.contributions + f.manualIn -
		f.expenseCash - f.purchaseCash - f.reimbursements - f.withdrawals - f.manualOut)
}

func (f moneyFlow) ownerBalance(opening float64) float64 {
	return roundMoney(opening + f.expenseOwner + f.purchaseOwner + f.contributions - f.reimbursements)
}

// Период и накопительные остатки используют один набор проводок. Учитываем покупку
// сырья в движении денег сразу, в прибыли — через себестоимость проданных товаров.
// Без связанной партии обычный расход по статье «Продукты» остаётся расходом.
func readMoneyFlow(tx *sql.Tx, accID int, off, from, to string, ownerOnly bool) (f moneyFlow, err error) {
	where := " WHERE account_id=?"
	args := []any{accID}
	if from != "" {
		where += " AND date(created_at,'localtime'" + off + ") >= ?"
		args = append(args, from)
	}
	if to != "" {
		where += " AND date(created_at,'localtime'" + off + ") <= ?"
		args = append(args, to)
	}
	// Суммируем в копейках, в том числе старые записи с дробной частью копейки.
	query := func(statement string, values ...any) {
		if err == nil {
			err = tx.QueryRow(statement+where, args...).Scan(values...)
		}
	}
	query(`SELECT
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE kind='contribution'),0)/100.0,
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE kind='reimbursement'),0)/100.0,
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE kind='withdrawal'),0)/100.0
		FROM owner_ledger`, &f.contributions, &f.reimbursements, &f.withdrawals)
	if err != nil {
		return f, err
	}
	rows, err := tx.Query(`SELECT IFNULL(payment_source,'cash'),
		IFNULL(g.purchase_ref,'') != '' AND EXISTS (
			SELECT 1 FROM stock_batches b WHERE b.account_id=g.account_id AND b.purchase_ref=g.purchase_ref
		) AS linked, SUM(ROUND(ROUND(amount,2)*100))/100.0
		FROM global_expenses g`+where+` GROUP BY 1, 2`, args...)
	if err != nil {
		return f, err
	}
	defer rows.Close()
	for rows.Next() {
		var source string
		var linked bool
		var amount float64
		if err := rows.Scan(&source, &linked, &amount); err != nil {
			return f, err
		}
		switch source {
		case "owner":
			if linked {
				f.purchaseOwner += amount
			} else {
				f.expenseOwner += amount
			}
		case "card":
			if linked {
				f.purchaseCard += amount
			} else {
				f.expenseCard += amount
			}
		default:
			if linked {
				f.purchaseCash += amount
			} else {
				f.expenseCash += amount
			}
		}
	}
	if err := rows.Err(); err != nil || ownerOnly {
		return f, err
	}
	query(`SELECT
		COALESCE(SUM(ROUND(total*100)) FILTER (WHERE payment_type='cash'),0)/100.0,
		COALESCE(SUM(ROUND(total*100)) FILTER (WHERE payment_type='transfer'),0)/100.0,
		COALESCE(SUM(ROUND(total*100)) FILTER (WHERE payment_type='debt'),0)/100.0
		FROM active_sales`, &f.salesCash, &f.salesCard, &f.salesDebt)
	query(`SELECT
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE IFNULL(method,'cash')='cash'),0)/100.0,
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE method='transfer'),0)/100.0
		FROM debt_payments`, &f.paidCash, &f.paidCard)
	query(`SELECT
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE type='in'),0)/100.0,
		COALESCE(SUM(ROUND(ROUND(amount,2)*100)) FILTER (WHERE type='out'),0)/100.0
		FROM cash_movements`, &f.manualIn, &f.manualOut)
	return f, err
}

func financeReadFailed(c *gin.Context) {
	c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось получить все данные для расчёта. Обновите отчёт."})
}

// GET /finance/owner — баланс расчётов с владельцем с даты старта и журнал операций.
func getOwnerFinance(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	accID := accountID(c)
	tx, err := db.Begin()
	if err != nil {
		financeReadFailed(c)
		return
	}
	defer tx.Rollback()
	off, err := dayOffset(tx, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}
	op, err := readOpeningBalances(tx, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}
	f, err := readMoneyFlow(tx, accID, off, op.AsOfDate, "", true)
	if err != nil {
		financeReadFailed(c)
		return
	}
	entries := []gin.H{}
	rows, err := tx.Query(`
		SELECT o.id, o.kind, o.amount, IFNULL(o.note,''), IFNULL(e.name,''), o.created_at
		FROM owner_ledger o
		LEFT JOIN employees e ON e.id = o.employee_id AND e.account_id = o.account_id
		WHERE o.account_id = ?
		ORDER BY o.id DESC LIMIT 100`, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id int
		var kind, note, empName, createdAt string
		var amount float64
		if err := rows.Scan(&id, &kind, &amount, &note, &empName, &createdAt); err != nil {
			financeReadFailed(c)
			return
		}
		entries = append(entries, gin.H{
			"id": id, "kind": kind, "amount": amount,
			"note": note, "employeeName": empName, "createdAt": createdAt,
		})
	}
	if rows.Err() != nil || tx.Commit() != nil {
		financeReadFailed(c)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"owed": f.ownerBalance(op.OwedToOwner), "openingOwed": op.OwedToOwner,
		"fromExpenses":  roundMoney(f.expenseOwner + f.purchaseOwner),
		"contributions": f.contributions, "reimbursements": f.reimbursements,
		"withdrawals": f.withdrawals, "entries": entries,
	})
}

// GET /finance/report?from=&to= — все разделы читаются в одном снимке базы.
// Заказ, оплаченный в процессе загрузки, либо попадёт во все расчёты, либо в следующий отчёт.
func getFinanceReport(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	accID := accountID(c)
	from, to := c.Query("from"), c.Query("to")
	if !validReportPeriod(from, to) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте даты отчёта"})
		return
	}
	tx, err := db.Begin()
	if err != nil {
		financeReadFailed(c)
		return
	}
	defer tx.Rollback()
	off, err := dayOffset(tx, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}
	op, err := readOpeningBalances(tx, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}
	start := op
	if to != "" && to < op.AsOfDate {
		// В прошлом периоде стартового баланса ещё не было.
		start = openingBalances{}
	}
	period, err := readMoneyFlow(tx, accID, off, from, to, false)
	if err != nil {
		financeReadFailed(c)
		return
	}
	cumulative := period
	if from != start.AsOfDate {
		cumulative, err = readMoneyFlow(tx, accID, off, start.AsOfDate, to, false)
		if err != nil {
			financeReadFailed(c)
			return
		}
	}

	// Замороженная себестоимость продажи, как в /sales/stats. Изменения в меню
	// не должны переписывать прибыль прошлых периодов.
	var cogs float64
	err = tx.QueryRow(`SELECT IFNULL(SUM(IFNULL(si.cost,0)*si.qty),0)
		FROM sale_items si JOIN active_sales s ON s.id=si.sale_id
		WHERE s.account_id=? AND (?='' OR date(s.created_at,'localtime'`+off+`)>=?)
		AND (?='' OR date(s.created_at,'localtime'`+off+`)<=?)`, accID, from, from, to, to).Scan(&cogs)
	if err != nil {
		financeReadFailed(c)
		return
	}
	cogs = roundMoney(cogs)
	revenue := roundMoney(period.salesCash + period.salesCard + period.salesDebt)
	grossProfit := roundMoney(revenue - cogs)
	expenses := roundMoney(period.expenseCash + period.expenseCard + period.expenseOwner)
	netProfit := roundMoney(grossProfit - expenses)

	owedToOwner := cumulative.ownerBalance(start.OwedToOwner)
	cashNow := roundMoney(start.Cash + cumulative.netCash())
	bank := roundMoney(start.Bank + cumulative.salesCard + cumulative.paidCard - cumulative.expenseCard - cumulative.purchaseCard)

	// Склад и задолженности клиентов — текущие. Если учёт ещё не открыт, показываем
	// стартовые оценки. При нулевом живом остатке начальный повторно не прибавляем.
	var receivables, inventoryLive float64
	err = tx.QueryRow(`SELECT IFNULL(SUM(MAX(oc,0)),?) FROM (
		SELECT `+debtBalanceSQL+` AS oc FROM debt_customers dc WHERE dc.account_id=?)`,
		start.CustomerDebts, accID).Scan(&receivables)
	if err != nil {
		financeReadFailed(c)
		return
	}
	err = tx.QueryRow(`SELECT CASE WHEN COUNT(*)=0 THEN ?
		ELSE IFNULL(SUM(quantity*unit_cost) FILTER (WHERE IFNULL(hidden,0)=0 AND IFNULL(deleted,0)=0),0)
		END FROM warehouse_items WHERE account_id=?`, start.InventoryValue, accID).Scan(&inventoryLive)
	if err != nil || tx.Commit() != nil {
		financeReadFailed(c)
		return
	}
	receivables, inventoryLive = roundMoney(receivables), roundMoney(inventoryLive)
	netPosition := roundMoney(cashNow + bank + inventoryLive + receivables - start.SupplierDebts - owedToOwner)

	c.JSON(http.StatusOK, gin.H{
		"period": gin.H{"from": from, "to": to},
		"pnl": gin.H{
			"revenueCash": period.salesCash, "revenueCard": period.salesCard, "revenueDebt": period.salesDebt, "revenue": revenue,
			"cogs": cogs, "grossProfit": grossProfit,
			"expenseCash": period.expenseCash, "expenseCard": period.expenseCard, "expenseOwner": period.expenseOwner,
			"expenses": expenses, "netProfit": netProfit,
		},
		"purchases": gin.H{
			"cash": period.purchaseCash, "card": period.purchaseCard, "owner": period.purchaseOwner,
			"total": roundMoney(period.purchaseCash + period.purchaseCard + period.purchaseOwner),
		},
		"cash": gin.H{
			"inSales": period.salesCash, "inOwner": period.contributions, "inDebt": period.paidCash, "inManual": period.manualIn,
			"outExpenses": period.expenseCash, "outPurchases": period.purchaseCash, "outManual": period.manualOut,
			"outReimburse": period.reimbursements, "outWithdraw": period.withdrawals, "net": period.netCash(),
		},
		"position": gin.H{
			"owedToOwner": owedToOwner, "cashNow": cashNow, "bank": bank,
			"inventory": inventoryLive, "receivables": receivables, "payables": start.SupplierDebts, "netPosition": netPosition,
		},
		"opening": op,
	})
}

// GET /finance/opening — стартовые балансы точки (или нули, если не заданы).
func getOpeningBalances(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	b, err := readOpeningBalances(db, accountID(c))
	if err != nil {
		financeReadFailed(c)
		return
	}
	c.JSON(http.StatusOK, b)
}

// PUT /finance/opening — задать/обновить стартовые балансы (одна строка на точку).
func setOpeningBalances(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	accID := accountID(c)
	var req openingBalances
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	req.AsOfDate = strings.TrimSpace(req.AsOfDate)
	if req.AsOfDate == "" || !validReportPeriod(req.AsOfDate, "") {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите дату начала учёта"})
		return
	}
	for _, v := range []*float64{&req.Cash, &req.Bank, &req.OwedToOwner, &req.InventoryValue, &req.CustomerDebts, &req.SupplierDebts} {
		*v = roundMoney(*v)
		if *v > maxSaleCents/100.0 || *v < -maxSaleCents/100.0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Слишком большая сумма стартового баланса"})
			return
		}
	}
	if _, err := db.Exec(`
		INSERT OR REPLACE INTO opening_balances
			(account_id, as_of_date, cash, bank, owed_to_owner, inventory_value, customer_debts, supplier_debts, revenue, expenses, note, updated_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, accID, strings.TrimSpace(req.AsOfDate), req.Cash, req.Bank, req.OwedToOwner, req.InventoryValue,
		req.CustomerDebts, req.SupplierDebts, req.Revenue, req.Expenses, strings.TrimSpace(req.Note),
		time.Now().Format(time.RFC3339)); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	getOpeningBalances(c)
}

// POST /finance/owner — записать движение по расчётам с владельцем.
func createOwnerEntry(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	accID := accountID(c)
	var req struct {
		Kind       string  `json:"kind"`
		Amount     float64 `json:"amount"`
		Note       string  `json:"note"`
		EmployeeID int     `json:"employeeId"`
		Date       string  `json:"date"` // необязательная дата пополнения (YYYY-MM-DD); иначе сейчас
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if !ownerKindValid(req.Kind) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверный тип операции"})
		return
	}
	req.Amount = roundMoney(req.Amount)
	if req.Amount <= 0 || !validCashAmount(req.Amount) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Сумма должна быть больше нуля"})
		return
	}
	createdAt, err := cashEntryTime(accID, req.Date)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	// Два кассира могут одновременно открыть форму на весь остаток. Повторяем
	// проверку внутри транзакции. Изъятия прибыли долг не затрагивают.
	tx, err := db.Begin()
	if err != nil {
		financeReadFailed(c)
		return
	}
	defer tx.Rollback()
	off, err := dayOffset(tx, accID)
	if err != nil {
		financeReadFailed(c)
		return
	}
	if req.Kind == "reimbursement" {
		op, err := readOpeningBalances(tx, accID)
		if err != nil {
			financeReadFailed(c)
			return
		}
		flow, err := readMoneyFlow(tx, accID, off, op.AsOfDate, "", true)
		if err != nil {
			financeReadFailed(c)
			return
		}
		if req.Amount > flow.ownerBalance(op.OwedToOwner) {
			c.JSON(http.StatusConflict, gin.H{"error": "Сумма возврата превышает текущий долг перед владельцем. Обновите остаток."})
			return
		}
	}
	if _, err := tx.Exec(`
		INSERT INTO owner_ledger(account_id, kind, amount, note, employee_id, created_at)
		VALUES(?, ?, ?, ?, ?, ?)
	`, accID, req.Kind, req.Amount, strings.TrimSpace(req.Note), req.EmployeeID, createdAt); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось записать операцию владельца"})
		return
	}
	getOwnerFinance(c)
}

// DELETE /finance/owner/:id — удалить запись леджера (владелец/админ).
func deleteOwnerEntry(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	if _, err := db.Exec(`DELETE FROM owner_ledger WHERE id=? AND account_id=?`, c.Param("id"), accountID(c)); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	getOwnerFinance(c)
}
