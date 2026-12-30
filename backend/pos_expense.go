package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// Соответствует getMyPermissions: без индивидуальной настройки кассир
// может вести расходы. При ошибке чтения разрешение не предполагаем.
func canRecordPOSExpense(tx *sql.Tx, user User) (bool, error) {
	if user.Role == "owner" || user.Role == "admin" || user.Role == "branch_admin" {
		return true, nil
	}
	var raw string
	err := tx.QueryRow("SELECT pages FROM user_permissions WHERE user_id=? AND workspace_id=?", user.ID, user.WorkspaceID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return cashierWorker(user), nil
	}
	if err != nil {
		return false, err
	}
	var pages []string
	if json.Unmarshal([]byte(raw), &pages) != nil {
		return false, nil
	}
	return slices.Contains(pages, "*") || slices.Contains(pages, "/expenses"), nil
}

// Наличные расходы уже входят в readOpenShift. Не создаём второе
// списание через cash_movements, в том числе при повторе после таймаута.
func createPOSExpense(c *gin.Context, e GlobalExpense, shiftID int, ref string) {
	user, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	if e.AccountID != 0 && e.AccountID != point {
		c.JSON(http.StatusForbidden, gin.H{"error": "Выберите текущую точку заново."})
		return
	}
	e.AccountID = point
	e.Name, e.Comment = strings.TrimSpace(e.Name), strings.TrimSpace(e.Comment)
	e.PurchaseRef, e.HasPhoto = "", false
	if shiftID <= 0 {
		c.JSON(http.StatusConflict, gin.H{"code": "shift_required", "error": "Сначала откройте смену."})
		return
	}
	if e.Amount <= 0 || !validCashAmount(e.Amount) || e.Name == "" || len(ref) > 128 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите название и сумму расхода с точностью до копейки."})
		return
	}
	if e.PaymentSource == "" {
		e.PaymentSource = "cash"
	}
	if e.PaymentSource != "cash" && e.PaymentSource != "card" && e.PaymentSource != "owner" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Выберите источник оплаты расхода."})
		return
	}
	failed := gin.H{"error": "Не удалось записать расход. Проверьте журнал и повторите попытку."}
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, failed)
		return
	}
	defer tx.Rollback()
	allowed, err := canRecordPOSExpense(tx, user)
	if err != nil {
		c.JSON(http.StatusInternalServerError, failed)
		return
	}
	if !allowed {
		c.JSON(http.StatusForbidden, gin.H{"error": "Владелец ограничил доступ к расходам."})
		return
	}
	name, err := cashierForSale(tx, c, point, e.EmployeeID)
	if err != nil || (cashierWorker(user) && e.EmployeeID <= 0) {
		c.JSON(http.StatusConflict, gin.H{"code": "cashier_required", "error": "Выберите кассира этой точки заново."})
		return
	}
	e.EmployeeName = name
	if ref != "" {
		// Подтверждение уже записанного расхода допустимо и после закрытия
		// смены. С тем же ключом нельзя создать другой расход.
		var same bool
		err := tx.QueryRow(`SELECT id, created_at, employee_name, IFNULL(photo_path,'') <> '',
			shift_id=? AND employee_id=? AND amount=? AND name=? AND category=? AND type=? AND comment=? AND payment_source=?
			FROM global_expenses WHERE account_id=? AND client_ref=? AND client_ref<>''`,
			shiftID, e.EmployeeID, e.Amount, e.Name, e.Category, e.Type, e.Comment, e.PaymentSource, point, ref,
		).Scan(&e.ID, &e.CreatedAt, &e.EmployeeName, &e.HasPhoto, &same)
		if err == nil {
			if !same {
				c.JSON(http.StatusConflict, gin.H{"code": "expense_changed", "error": "Предыдущий расход уже сохранён. Проверьте журнал перед добавлением нового."})
				return
			}
			c.JSON(http.StatusOK, e)
			return
		}
		if !errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusInternalServerError, failed)
			return
		}
	}
	now := time.Now()
	if err := requireCurrentCashShift(tx, point, shiftID, now); err != nil {
		if errors.Is(err, errCashShiftRequired) {
			c.JSON(http.StatusConflict, gin.H{"code": "shift_required", "error": err.Error()})
		} else {
			c.JSON(http.StatusInternalServerError, failed)
		}
		return
	}
	e.CreatedAt = now.Format(time.RFC3339)
	if err := insertExpenseRecord(tx, &e, shiftID, ref); err != nil || tx.Commit() != nil {
		c.JSON(http.StatusInternalServerError, failed)
		return
	}
	c.JSON(http.StatusOK, e)
}
