package main

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// Денежная касса (смена). Закрывает реальный сценарий «почему в кассе вот столько»:
// открываешь смену с разменом → система копит продажи налом и ручные внесения/изъятия →
// на закрытии вводишь фактически пересчитанные деньги → видно недостачу/излишек.

// cashEntryTime ставит операции текущего рабочего дня в текущую смену.
// Для старых записей выбираем время в пределах указанного рабочего дня.
func cashEntryTime(accID int, date string) (string, error) {
	date = strings.TrimSpace(date)
	if date == "" {
		return time.Now().Format(time.RFC3339), nil
	}
	d, err := time.ParseInLocation(time.DateOnly, date, time.Local)
	if err != nil {
		return "", errors.New("Укажите дату в формате ГГГГ-ММ-ДД")
	}
	settings, err := readBusinessDay(db, accID)
	if err != nil {
		return "", errors.New("Не удалось определить рабочий день точки")
	}
	now := time.Now()
	today := settings.date(now).Format(time.DateOnly)
	if date > today {
		return "", errors.New("Нельзя записать операцию за будущий рабочий день")
	}
	if date == today {
		return now.Format(time.RFC3339), nil
	}
	minutes := max(settings.startMinutes(), 12*60)
	return time.Date(d.Year(), d.Month(), d.Day(), minutes/60, minutes%60, 0, 0, time.Local).Format(time.RFC3339), nil
}

func validCashAmount(amount float64) bool {
	return amount >= 0 && amount <= maxSaleCents/100.0 && amount == roundMoney(amount)
}

type cashShiftView struct {
	ID           int `json:"id"`
	saleStartID  int
	Status       string  `json:"status"`
	OpeningCash  float64 `json:"openingCash"`
	OpenedBy     string  `json:"openedBy"`
	OpenedAt     string  `json:"openedAt"`
	ClosedBy     string  `json:"closedBy"`
	ClosedAt     string  `json:"closedAt"`
	CashSales    float64 `json:"cashSales"`
	CashIn       float64 `json:"cashIn"`
	CashOut      float64 `json:"cashOut"`
	CashExpenses float64 `json:"cashExpenses"` // расходы, оплаченные из кассы за смену
	OwnerCash    float64 `json:"ownerCash"`    // расчёты с владельцем (вклад +, возврат/изъятие −) за смену
	DebtCash     float64 `json:"debtCash"`     // погашения долгов наличными за смену
	Expected     float64 `json:"expectedCash"`
	Counted      float64 `json:"countedCash"`
	Difference   float64 `json:"difference"`
	Note         string  `json:"note"`
}

// Один снимок данных для проверки кассы и закрытия смены. Внутри транзакции
// читаем через tx. Ошибку расчёта нельзя подменять нулевым движением денег.
// Складываем целые копейки. Старые платежи иногда содержат доли копейки,
// округляем их так же, как при построении финансового отчёта.
func readOpenShift(reader interface{ QueryRow(string, ...any) *sql.Row }, accID int, until string) (*cashShiftView, error) {
	var s cashShiftView
	err := reader.QueryRow(`
		SELECT sh.id, sh.status, sh.opening_cash, IFNULL(sh.opened_by,''), sh.opened_at, IFNULL(sh.note,''), sh.sale_start_id,
			(SELECT IFNULL(SUM(ROUND(total*100)),0)/100.0 FROM active_sales
			 WHERE account_id=sh.account_id AND payment_type='cash' AND id>sh.sale_start_id
			 AND datetime(created_at) BETWEEN datetime(sh.opened_at) AND datetime(?2)),
			(SELECT IFNULL(SUM(ROUND(ROUND(amount,2)*100)),0)/100.0 FROM cash_movements
			 WHERE account_id=sh.account_id AND shift_id=sh.id AND type='in'
			 AND (NULLIF(created_at,'') IS NULL OR datetime(created_at)<=datetime(?2))),
			(SELECT IFNULL(SUM(ROUND(ROUND(amount,2)*100)),0)/100.0 FROM cash_movements
			 WHERE account_id=sh.account_id AND shift_id=sh.id AND type='out'
			 AND (NULLIF(created_at,'') IS NULL OR datetime(created_at)<=datetime(?2))),
			(SELECT IFNULL(SUM(ROUND(ROUND(amount,2)*100)),0)/100.0 FROM global_expenses
			 WHERE account_id=sh.account_id AND IFNULL(payment_source,'cash')='cash' AND id>sh.expense_start_id
			 AND datetime(created_at) BETWEEN datetime(sh.opened_at) AND datetime(?2)),
			(SELECT IFNULL(SUM(ROUND(ROUND(amount,2)*100) * CASE WHEN kind='contribution' THEN 1 ELSE -1 END),0)/100.0 FROM owner_ledger
			 WHERE account_id=sh.account_id AND id>sh.owner_start_id
			 AND datetime(created_at) BETWEEN datetime(sh.opened_at) AND datetime(?2)),
			(SELECT IFNULL(SUM(ROUND(ROUND(amount,2)*100)),0)/100.0 FROM debt_payments
			 WHERE account_id=sh.account_id AND IFNULL(method,'cash')='cash' AND id>sh.debt_payment_start_id
			 AND datetime(created_at) BETWEEN datetime(sh.opened_at) AND datetime(?2))
		FROM cash_shifts sh WHERE sh.account_id=?1 AND sh.status='open' ORDER BY sh.id DESC LIMIT 1
	`, accID, until).Scan(&s.ID, &s.Status, &s.OpeningCash, &s.OpenedBy, &s.OpenedAt, &s.Note, &s.saleStartID,
		&s.CashSales, &s.CashIn, &s.CashOut, &s.CashExpenses, &s.OwnerCash, &s.DebtCash)
	if err != nil {
		return nil, err
	}
	s.OpeningCash = roundMoney(s.OpeningCash)
	s.Expected = roundMoney(s.OpeningCash + s.CashSales + s.CashIn + s.DebtCash - s.CashOut - s.CashExpenses + s.OwnerCash)
	return &s, nil
}

func loadOpenShift(accID int) (*cashShiftView, bool) {
	s, err := readOpenShift(db, accID, time.Now().Format(time.RFC3339))
	return s, err == nil
}

// GET /cash/shift/current — открытая смена текущего рабочего дня точки.
func getCurrentCashShift(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	s, d, err := currentCashShift(accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.Header("Cache-Control", "no-store")
	if s == nil {
		c.JSON(http.StatusOK, gin.H{"open": false, "businessDate": d.date()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"open": true, "businessDate": d.date(), "shift": s})
}

// GET /cash/shift/sales — чеки открытой смены, иначе текущего рабочего дня.
func getShiftSales(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	s, d, err := currentCashShift(accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.Header("Cache-Control", "no-store")
	if s != nil {
		sales, err := querySalesWhere(
			[]string{"s.account_id = ?", "s.id > ?", "datetime(s.created_at) BETWEEN datetime(?) AND datetime(?)"},
			[]any{accID, s.saleStartID, s.OpenedAt, d.now.Format(time.RFC3339)},
		)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"open": true, "scope": "shift", "businessDate": d.date(), "openedAt": s.OpenedAt, "openedBy": s.OpenedBy, "sales": sales})
		return
	}
	sales, err := querySalesWhere(
		[]string{"s.account_id = ?", "datetime(s.created_at) >= datetime(?)", "datetime(s.created_at) < datetime(?)"},
		[]any{accID, d.start.Format(time.RFC3339), d.start.AddDate(0, 0, 1).Format(time.RFC3339)},
	)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"open": false, "scope": "today", "businessDate": d.date(), "sales": sales})
}

// Имя из старого клиента принимаем только без идентификатора кассира.
// При явном выборе используем имя и проверку доступа из продажи.
type cashActor struct {
	EmployeeID   *int   `json:"employeeId"`
	EmployeeName string `json:"employeeName"`
}

func (actor cashActor) bind(tx *sql.Tx, c *gin.Context, accID int, name *string) bool {
	if actor.EmployeeID == nil {
		return true
	}
	sale := Sale{AccountID: accID, EmployeeID: *actor.EmployeeID, EmployeeName: actor.EmployeeName}
	if !bindSaleCashier(tx, c, &sale) {
		return false
	}
	*name = sale.EmployeeName
	return true
}

// При конфликте до записи операции сохраняем результат автоматического
// закрытия. Даже устаревшее устройство не должно оставлять старую смену открытой.
func shiftConflict(c *gin.Context, tx *sql.Tx, d cashDay, message string) {
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusConflict, gin.H{"error": message, "code": "shift_required", "businessDate": d.date()})
}

// POST /cash/shift/open — открыть смену с разменом
func openCashShift(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	var req struct {
		cashActor
		OpeningCash  *float64 `json:"openingCash"`
		BusinessDate *string  `json:"businessDate"`
		OpenedBy     string   `json:"openedBy"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.OpeningCash == nil || !validCashAmount(*req.OpeningCash) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите начальную сумму от нуля с точностью до копейки"})
		return
	}
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	day, err := advanceCashDay(tx, accID, time.Now())
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if req.BusinessDate != nil && *req.BusinessDate != day.date() {
		shiftConflict(c, tx, day, "Рабочий день изменился. Обновите кассу и заново укажите начальный остаток.")
		return
	}
	if !req.bind(tx, c, accID, &req.OpenedBy) {
		return
	}
	// Все четыре журнала имеют AUTOINCREMENT. Верхние границы сохраняются
	// одновременно с открытием. Старые смены с нулевыми ID работают по датам.
	res, err := tx.Exec(`
		INSERT INTO cash_shifts(account_id, status, opening_cash, opened_by, opened_at,
			sale_start_id, expense_start_id, owner_start_id, debt_payment_start_id)
		SELECT ?1, 'open', ?2, ?3, ?4,
			(SELECT IFNULL(MAX(id),0) FROM sales WHERE account_id=?1),
			(SELECT IFNULL(MAX(id),0) FROM global_expenses WHERE account_id=?1),
			(SELECT IFNULL(MAX(id),0) FROM owner_ledger WHERE account_id=?1),
			(SELECT IFNULL(MAX(id),0) FROM debt_payments WHERE account_id=?1)
		WHERE NOT EXISTS (SELECT 1 FROM cash_shifts WHERE account_id=?1 AND status='open')
	`, accID, *req.OpeningCash, strings.TrimSpace(req.OpenedBy), day.now.Format(time.RFC3339))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if n, err := res.RowsAffected(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	} else if n == 0 {
		shiftConflict(c, tx, day, "Смена уже открыта. Обновите кассу.")
		return
	}
	respondWithUpdatedShift(c, tx, accID, day)
}

func respondWithUpdatedShift(c *gin.Context, tx *sql.Tx, accID int, day cashDay) {
	s, err := readOpenShift(tx, accID, day.now.Format(time.RFC3339))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	respondWithShift(c, tx, s, day)
}

func respondWithShift(c *gin.Context, tx *sql.Tx, s *cashShiftView, day cashDay) {
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"open": true, "businessDate": day.date(), "shift": s, "id": s.ID})
}

// Старые клиенты не присылают идентификатор смены.
func shiftForUpdate(c *gin.Context, tx *sql.Tx, accID, shiftID int) (*cashShiftView, cashDay) {
	day, err := advanceCashDay(tx, accID, time.Now())
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return nil, day
	}
	if day.shiftID == 0 || shiftID != 0 && shiftID != day.shiftID {
		shiftConflict(c, tx, day, errCashShiftRequired.Error())
		return nil, day
	}
	s, err := readOpenShift(tx, accID, day.now.Format(time.RFC3339))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return nil, day
	}
	return s, day
}

func (s *cashShiftView) matchesExpectedCash(c *gin.Context, expected *float64) bool {
	if expected != nil && *expected != s.Expected {
		c.JSON(http.StatusConflict, gin.H{"error": "Сумма в кассе изменилась. Обновите кассу и сверьте остаток."})
		return false
	}
	return true
}

// POST /cash/movement — ручное внесение/изъятие наличных в текущую смену
func addCashMovement(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	var req struct {
		cashActor
		ShiftID      int      `json:"shiftId"`
		ExpectedCash *float64 `json:"expectedCash"`
		Type         string   `json:"type"` // in | out
		Amount       float64  `json:"amount"`
		Note         string   `json:"note"`
		By           string   `json:"by"`
		ClientRef    string   `json:"clientRef"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.Type != "in" && req.Type != "out" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Тип должен быть in или out"})
		return
	}
	if req.Amount <= 0 || !validCashAmount(req.Amount) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите сумму больше нуля с точностью до копейки"})
		return
	}
	req.ClientRef = strings.TrimSpace(req.ClientRef)
	if len(req.ClientRef) > 128 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Слишком длинный идентификатор операции."})
		return
	}
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	s, day := shiftForUpdate(c, tx, accID, req.ShiftID)
	if s == nil || !req.bind(tx, c, accID, &req.By) {
		return
	}
	req.Note, req.By = strings.TrimSpace(req.Note), strings.TrimSpace(req.By)
	employeeID := 0
	if req.EmployeeID != nil {
		employeeID = *req.EmployeeID
	}
	// После потери ответа ожидаемый остаток уже изменился самой операцией.
	// Сверяем повтор до проверки остатка, но только в действующей смене.
	if req.ClientRef != "" {
		var same bool
		err := tx.QueryRow(`
			SELECT shift_id=? AND type=? AND amount=? AND note=? AND employee_id=?
			       AND (employee_id>0 OR created_by=?)
			FROM cash_movements WHERE account_id=? AND client_ref=? AND client_ref!=''
		`, s.ID, req.Type, req.Amount, req.Note, employeeID, req.By, accID, req.ClientRef).Scan(&same)
		if err == nil {
			if !same {
				c.JSON(http.StatusConflict, gin.H{"code": "movement_changed", "error": "Операция уже записана с другими данными. Проверьте движения кассы."})
				return
			}
			respondWithShift(c, tx, s, day)
			return
		}
		if !errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
	}
	if !s.matchesExpectedCash(c, req.ExpectedCash) {
		return
	}
	if _, err := tx.Exec(`
		INSERT INTO cash_movements(account_id, shift_id, type, amount, note, created_by, created_at, employee_id, client_ref)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, accID, s.ID, req.Type, req.Amount, req.Note, req.By, day.now.Format(time.RFC3339), employeeID, req.ClientRef); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	respondWithUpdatedShift(c, tx, accID, day)
}

// POST /cash/shift/close — закрыть смену с фактическим пересчётом наличных
func closeCashShift(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	var req struct {
		cashActor
		ShiftID      int      `json:"shiftId"`
		ExpectedCash *float64 `json:"expectedCash"`
		CountedCash  *float64 `json:"countedCash"`
		ClosedBy     string   `json:"closedBy"`
		Note         string   `json:"note"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.CountedCash == nil || !validCashAmount(*req.CountedCash) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите пересчитанную сумму от нуля с точностью до копейки"})
		return
	}
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	s, day := shiftForUpdate(c, tx, accID, req.ShiftID)
	if s == nil || !s.matchesExpectedCash(c, req.ExpectedCash) || !req.bind(tx, c, accID, &req.ClosedBy) {
		return
	}
	if err := finishCashShift(tx, accID, s, day.now, strings.TrimSpace(req.ClosedBy), req.CountedCash, strings.TrimSpace(req.Note)); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"open":         false,
		"expectedCash": s.Expected,
		"countedCash":  *req.CountedCash,
		"difference":   roundMoney(*req.CountedCash - s.Expected),
		"businessDate": day.date(),
		"cashSales":    s.CashSales,
		"cashIn":       s.CashIn,
		"cashOut":      s.CashOut,
		"cashExpenses": s.CashExpenses,
		"ownerCash":    s.OwnerCash,
		"debtCash":     s.DebtCash,
		"openingCash":  s.OpeningCash,
	})
}

// GET /cash/shifts — история закрытых смен
func listCashShifts(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()
	if _, err := advanceCashDay(tx, accID, time.Now()); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	rows, err := tx.Query(`
		SELECT id, status, opening_cash, IFNULL(opened_by,''), IFNULL(opened_at,''), IFNULL(closed_by,''), IFNULL(closed_at,''),
		       cash_sales, cash_in, cash_out, IFNULL(cash_expenses,0), IFNULL(owner_cash,0), IFNULL(debt_cash,0), expected_cash, counted_cash, difference, IFNULL(note,'')
		FROM cash_shifts WHERE account_id=? AND status='closed' ORDER BY id DESC LIMIT 60
	`, accID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	type historyShift struct {
		cashShiftView
		Counted    *float64 `json:"countedCash"`
		Difference *float64 `json:"difference"`
		AutoClosed bool     `json:"autoClosed"`
	}
	list := []historyShift{}
	for rows.Next() {
		var s historyShift
		if err := rows.Scan(&s.ID, &s.Status, &s.OpeningCash, &s.OpenedBy, &s.OpenedAt, &s.ClosedBy, &s.ClosedAt,
			&s.CashSales, &s.CashIn, &s.CashOut, &s.CashExpenses, &s.OwnerCash, &s.DebtCash, &s.Expected, &s.Counted, &s.Difference, &s.Note); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		s.AutoClosed = s.Counted == nil
		list = append(list, s)
	}
	if err := rows.Err(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}
