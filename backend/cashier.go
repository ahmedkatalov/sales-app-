package main

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

const defaultCashierReset = "07:00"

// A register profile belongs to its point. user_id=0 is a shared profile,
// including all profiles that existed before per-login assignment.
func cashierPoint(c *gin.Context) (User, int, bool) {
	u, ok := currentUser(c)
	if !ok {
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "Войдите в аккаунт."})
		return u, 0, false
	}
	id := accountID(c)
	if requested := requestedDataAccountID(c); id <= 0 || requested > 0 && requested != id {
		c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "Эта точка недоступна. Выберите точку заново."})
		return u, 0, false
	}
	return u, id, true
}

func cashierWorker(u User) bool { return u.Role == "worker" || u.Role == "workspace" }

func canAssignCashier(owner, point, user int) bool {
	if user == 0 {
		return true
	}
	var allowed bool
	err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM users u
	WHERE u.id=? AND COALESCE(NULLIF(u.owner_account_id,0),u.account_id)=?
	AND u.role IN ('worker','workspace') AND
	(COALESCE(NULLIF(u.data_account_id,0),?*100000 + u.workspace_id)=?
	OR EXISTS(SELECT 1 FROM user_workspaces uw JOIN workspaces w
	    ON w.id=uw.workspace_id AND w.account_id=uw.owner_account_id
	    WHERE uw.user_id=u.id AND uw.owner_account_id=? AND uw.data_account_id=?
	    AND uw.data_account_id=w.account_id*100000+w.id
	    AND uw.role IN ('worker','workspace'))))`, user, owner, owner, point, owner, point).Scan(&allowed)
	return err == nil && allowed
}

func assignCashier(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	u, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	var input struct {
		UserID *int `json:"userId"`
	}
	if c.ShouldBindJSON(&input) != nil || input.UserID == nil || !canAssignCashier(u.OwnerAccountID, point, *input.UserID) {
		c.JSON(400, gin.H{"error": "Выберите логин работников этой точки."})
		return
	}
	res, err := db.Exec(`UPDATE employees AS target SET user_id=? WHERE target.id=? AND target.account_id=?
 AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.id<>target.id AND e.account_id=target.account_id
 AND e.name=target.name AND (?=0 OR e.user_id IN (0,?)))`, *input.UserID, c.Param("id"), point, *input.UserID, *input.UserID)
	if err != nil {
		c.JSON(500, gin.H{"error": "Не удалось изменить привязку кассы."})
		return
	}
	if n, _ := res.RowsAffected(); n != 1 {
		var exists bool
		if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM employees WHERE account_id=? AND id=?)", point, c.Param("id")).Scan(&exists); err != nil {
			c.JSON(500, gin.H{"error": "Не удалось проверить кассу."})
		} else if exists {
			c.JSON(409, gin.H{"error": "В этом логине уже есть касса с таким именем."})
		} else {
			c.JSON(404, gin.H{"error": "Касса не найдена на этой точке."})
		}
		return
	}
	c.JSON(200, gin.H{"ok": true, "userId": *input.UserID})
}

// Called inside the same transaction that writes a sale. Never use db here
// (SQLite is limited to one connection), or trust a client-supplied name.
func cashierForSale(tx *sql.Tx, c *gin.Context, account int, employeeID int) (string, error) {
	userID := c.GetInt("authedUserID")
	var role string
	if userID > 0 {
		if err := tx.QueryRow("SELECT role FROM users WHERE id=?", userID).Scan(&role); err != nil {
			return "", errors.New("Не удалось проверить аккаунт кассира.")
		}
	}
	worker := role == "worker" || role == "workspace"
	if requested := requestedDataAccountID(c); worker && requested > 0 && requested != account {
		return "", errors.New("Точка больше недоступна. Выберите точку заново.")
	}
	if employeeID == 0 {
		if role == "branch_admin" {
			return "Администратор", nil
		}
		if userID > 0 && (role == "owner" || role == "admin" || role == "") {
			return "Владелец", nil
		}
		if worker {
			var exists bool
			if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM employees WHERE account_id=?)", account).Scan(&exists); err != nil || exists {
				return "", errors.New("Сначала выберите кассу сотрудника.")
			}
		}
		return "", nil
	}
	var name string
	var assigned int
	err := tx.QueryRow(`SELECT name,user_id FROM employees WHERE id=? AND account_id=?`, employeeID, account).Scan(&name, &assigned)
	if err != nil || strings.TrimSpace(name) == "" || worker && assigned != 0 && assigned != userID {
		return "", errors.New("Касса недоступна. Выберите сотрудника заново.")
	}
	return name, nil
}

func validCashierReset(value string) bool {
	_, err := time.Parse("15:04", value)
	return len(value) == 5 && err == nil
}

func getCashierSettings(c *gin.Context) {
	_, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	var reset string
	err := db.QueryRow("SELECT cashier_reset_time FROM account_settings WHERE account_id=?", point).Scan(&reset)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		c.JSON(500, gin.H{"error": "Не удалось загрузить время выбора кассы."})
		return
	}
	if !validCashierReset(reset) {
		reset = defaultCashierReset
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(200, gin.H{"resetTime": reset})
}

func setCashierSettings(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	_, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	var body struct {
		Reset string `json:"resetTime"`
	}
	if c.ShouldBindJSON(&body) != nil || !validCashierReset(body.Reset) {
		c.JSON(400, gin.H{"error": "Укажите время от 00:00 до 23:59."})
		return
	}
	_, err := db.Exec(`INSERT INTO account_settings(account_id,cashier_reset_time) VALUES(?,?)
	ON CONFLICT(account_id) DO UPDATE SET cashier_reset_time=excluded.cashier_reset_time`, point, body.Reset)
	if err != nil {
		c.JSON(500, gin.H{"error": "Не удалось сохранить время выбора кассы."})
		return
	}
	c.JSON(200, gin.H{"ok": true, "resetTime": body.Reset})
}
