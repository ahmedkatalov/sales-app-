package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// deleteWorkspaceDataTx удаляет ВСЕ данные, скоупленные dataAccountID (одна точка/филиал):
// дети раньше родителей (sale_items до sales, items/months до folders). Используется и при
// удалении филиала, и при удалении всей компании — чтобы не оставалось сирот.
func deleteWorkspaceDataTx(tx *sql.Tx, dataID int) error {
	stmts := []string{
		`DELETE FROM receipt_print_jobs WHERE account_id = ?`,
		`DELETE FROM receipt_stations WHERE account_id = ?`,
		`DELETE FROM receipt_deliveries WHERE account_id = ?`,
		`DELETE FROM receipt_settings WHERE account_id = ?`,
		`DELETE FROM sale_stock WHERE account_id = ?`,
		`DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE account_id = ?)`,
		`DELETE FROM sales WHERE account_id = ?`,
		`DELETE FROM items WHERE folder_id IN (SELECT id FROM folders WHERE account_id = ?)`,
		`DELETE FROM months WHERE folder_id IN (SELECT id FROM folders WHERE account_id = ?)`,
		`DELETE FROM expenses WHERE account_id = ?`,
		`DELETE FROM folders WHERE account_id = ?`,
		`DELETE FROM pending_sale_reservations WHERE account_id = ?`,
		`DELETE FROM pending_sales WHERE account_id = ?`,
		`DELETE FROM online_orders WHERE account_id = ?`,
		`DELETE FROM pending_sale_requests WHERE account_id = ?`,
		`DELETE FROM stock_batches WHERE account_id = ?`,
		`DELETE FROM warehouse_movements WHERE account_id = ?`,
		`DELETE FROM product_recipes WHERE account_id = ?`,
		`DELETE FROM warehouse_items WHERE account_id = ?`,
		`DELETE FROM menu_products WHERE account_id = ?`,
		`DELETE FROM product_categories WHERE account_id = ?`,
		`DELETE FROM product_types WHERE account_id = ?`,
		`DELETE FROM debts WHERE account_id = ?`,
		`DELETE FROM debt_customers WHERE account_id = ?`,
		`DELETE FROM debt_payments WHERE account_id = ?`,
		`DELETE FROM owner_ledger WHERE account_id = ?`,
		`DELETE FROM opening_balances WHERE account_id = ?`,
		`DELETE FROM cash_movements WHERE account_id = ?`,
		`DELETE FROM cash_shifts WHERE account_id = ?`,
		`DELETE FROM global_expenses WHERE account_id = ?`,
		`DELETE FROM employees WHERE account_id = ?`,
		`DELETE FROM cards WHERE account_id = ?`,
		`DELETE FROM account_settings WHERE account_id = ?`,
	}
	for _, s := range stmts {
		if _, err := tx.Exec(s, dataID); err != nil {
			return err
		}
	}
	return nil
}

// PUT /account — переименование владельца/компании (accounts.name → ownerName в сессии).
// Только владелец, только своего аккаунта.
func updateAccountName(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	owner := ownerAccountID(c)
	var req struct {
		Name string `json:"name"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверный формат данных"})
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Введите имя владельца"})
		return
	}
	if r := []rune(name); len(r) > 60 {
		name = strings.TrimSpace(string(r[:60]))
	}
	if _, err := db.Exec(`UPDATE accounts SET name = ? WHERE id = ?`, name, owner); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "name": name})
}

func getWorkspaces(c *gin.Context) {
	ownerID := ownerAccountID(c)

	rows, err := db.Query(`
		SELECT id, account_id, name, IFNULL(is_main, 0), created_at
		FROM workspaces
		WHERE account_id = ?
		ORDER BY is_main DESC, id DESC
	`, ownerID)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Workspace{}

	for rows.Next() {
		var w Workspace
		var isMainInt int

		if err := rows.Scan(&w.ID, &w.AccountID, &w.Name, &isMainInt, &w.CreatedAt); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		w.IsMain = isMainInt == 1
		w.DataAccountID = workspaceDataAccountID(w.AccountID, w.ID)
		list = append(list, w)
	}

	if len(list) == 0 {
		var accountName string
		_ = db.QueryRow(`SELECT name FROM accounts WHERE id = ?`, ownerID).Scan(&accountName)
		w := ensureMainWorkspace(ownerID, accountName)
		list = append(list, w)
	}

	c.JSON(http.StatusOK, list)
}

func createWorkspace(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	var req struct {
		AccountID int    `json:"accountId"`
		Name      string `json:"name"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	req.AccountID = ownerAccountID(c)

	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Введите название филиала"})
		return
	}

	now := time.Now().Format(time.RFC3339)
	res, err := db.Exec(`
		INSERT INTO workspaces(account_id, name, is_main, created_at)
		VALUES(?, ?, 0, ?)
	`, req.AccountID, req.Name, now)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	id, _ := res.LastInsertId()
	w := Workspace{
		ID:            int(id),
		AccountID:     req.AccountID,
		DataAccountID: workspaceDataAccountID(req.AccountID, int(id)),
		Name:          req.Name,
		IsMain:        false,
		CreatedAt:     now,
	}

	c.JSON(http.StatusOK, w)
}

func deleteWorkspace(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	ownerID := ownerAccountID(c)
	id, _ := strconv.Atoi(c.Param("id"))

	var isMain int
	err := db.QueryRow(`SELECT IFNULL(is_main, 0) FROM workspaces WHERE id = ? AND account_id = ?`, id, ownerID).Scan(&isMain)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Филиал не найден"})
		return
	}
	if isMain == 1 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Основную точку удалить нельзя"})
		return
	}

	dataID := workspaceDataAccountID(ownerID, id)

	tx, err := db.Begin()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer tx.Rollback()

	// Все данные точки (склад, продажи, долги, касса, расходы, леджер и т.д.)
	if err := deleteWorkspaceDataTx(tx, dataID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	// Пользователи филиала и их доступы. Сессии удаляем ДО пользователей (иначе останутся сироты-токены).
	if _, err := tx.Exec(`DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE IFNULL(owner_account_id, account_id) = ? AND workspace_id = ? AND role IN ('branch_admin', 'worker', 'workspace'))`, ownerID, id); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`DELETE FROM users WHERE IFNULL(owner_account_id, account_id) = ? AND workspace_id = ? AND role IN ('branch_admin', 'worker', 'workspace')`, ownerID, id); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`DELETE FROM user_workspaces WHERE owner_account_id = ? AND workspace_id = ?`, ownerID, id); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`DELETE FROM user_permissions WHERE owner_account_id = ? AND workspace_id = ?`, ownerID, id); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if _, err := tx.Exec(`DELETE FROM workspaces WHERE id = ? AND account_id = ?`, id, ownerID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	if err := tx.Commit(); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.Status(http.StatusOK)
}

// Owners manage all logins. A point administrator manages local logins and
// can assign cashiers to workers explicitly granted access to this point.
func loginScope(c *gin.Context) (owner, workspace int, ok bool) {
	if !requireManager(c) {
		return 0, 0, false
	}
	u, found := currentUser(c)
	if !found || (u.Role == "branch_admin" && u.WorkspaceID <= 0) {
		c.JSON(http.StatusForbidden, gin.H{"error": "Выберите доступную точку."})
		return 0, 0, false
	}
	if u.Role == "branch_admin" {
		return u.OwnerAccountID, u.WorkspaceID, true
	}
	return u.OwnerAccountID, 0, true
}

func getWorkspaceUsers(c *gin.Context) {
	ownerID, localID, ok := loginScope(c)
	if !ok {
		return
	}

	rows, err := db.Query(`
		SELECT 
			u.id,
			u.account_id,
			IFNULL(u.owner_account_id, 0),
			IFNULL(u.workspace_id, 0),
			IFNULL(u.data_account_id, 0),
			u.username,
			CASE 
				WHEN u.role = 'workspace' THEN 'worker'
				ELSE u.role
			END,
			IFNULL(w.name, '')
		FROM users u
		LEFT JOIN workspaces w ON w.id = u.workspace_id AND w.account_id = COALESCE(NULLIF(u.owner_account_id, 0), u.account_id)
		WHERE COALESCE(NULLIF(u.owner_account_id, 0), u.account_id) = ?
		  AND u.role IN ('branch_admin', 'worker', 'workspace')
		  AND (?=0 OR u.workspace_id=? OR EXISTS (
		      SELECT 1 FROM user_workspaces uw WHERE uw.user_id=u.id AND uw.owner_account_id=?
		      AND uw.workspace_id=? AND uw.role IN ('worker','workspace')))
		ORDER BY u.id DESC
	`, ownerID, localID, localID, ownerID, localID)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []gin.H{}

	for rows.Next() {
		var u User
		if err := rows.Scan(&u.ID, &u.AccountID, &u.OwnerAccountID, &u.WorkspaceID, &u.DataAccountID, &u.Username, &u.Role, &u.WorkspaceName); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if u.DataAccountID == 0 && u.WorkspaceID > 0 {
			u.DataAccountID = workspaceDataAccountID(ownerID, u.WorkspaceID)
		}

		list = append(list, gin.H{
			"id":             u.ID,
			"accountId":      u.AccountID,
			"ownerAccountId": u.OwnerAccountID,
			"workspaceId":    u.WorkspaceID,
			"dataAccountId":  u.DataAccountID,
			"username":       u.Username,
			"role":           u.Role,
			"workspaceName":  u.WorkspaceName,
		})
	}

	c.JSON(http.StatusOK, list)
}

func createWorkspaceUser(c *gin.Context) {
	ownerID, localID, ok := loginScope(c)
	if !ok {
		return
	}
	var req struct {
		OwnerAccountID int    `json:"ownerAccountId"`
		WorkspaceID    int    `json:"workspaceId"`
		Username       string `json:"username"`
		Password       string `json:"password"`
		Role           string `json:"role"`
	}

	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if req.OwnerAccountID != 0 && req.OwnerAccountID != ownerID || localID != 0 && req.WorkspaceID != localID {
		c.JSON(http.StatusForbidden, gin.H{"error": "Выберите доступную точку."})
		return
	}
	req.OwnerAccountID = ownerID

	req.Username = strings.TrimSpace(req.Username)
	req.Password = strings.TrimSpace(req.Password)
	req.Role = strings.TrimSpace(req.Role)
	if req.Role == "" {
		req.Role = "worker"
	}

	if req.Role != "branch_admin" && req.Role != "worker" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "role must be branch_admin or worker"})
		return
	}

	if req.WorkspaceID == 0 || req.Username == "" || req.Password == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "workspaceId, username and password required"})
		return
	}

	var workspaceName string
	err := db.QueryRow(`
		SELECT name
		FROM workspaces
		WHERE id = ? AND account_id = ?
	`, req.WorkspaceID, req.OwnerAccountID).Scan(&workspaceName)

	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Рабочая точка не найдена"})
		return
	}

	dataID := workspaceDataAccountID(req.OwnerAccountID, req.WorkspaceID)

	// Хешируем пароль перед сохранением
	hashedPassword, err := hashPassword(req.Password)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Не удалось задать пароль. Попробуйте более короткий пароль."})
		return
	}

	// Email берём из username если похоже на email
	emailVal := ""
	if strings.Contains(req.Username, "@") {
		emailVal = req.Username
	}

	res, err := db.Exec(`
		INSERT INTO users(account_id, owner_account_id, workspace_id, data_account_id, username, email, password, role, created_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, req.OwnerAccountID, req.OwnerAccountID, req.WorkspaceID, dataID, req.Username, emailVal, hashedPassword, req.Role, time.Now().Format(time.RFC3339))

	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Такой логин уже существует"})
		return
	}

	id, _ := res.LastInsertId()

	c.JSON(http.StatusOK, gin.H{
		"id":             int(id),
		"accountId":      req.OwnerAccountID,
		"ownerAccountId": req.OwnerAccountID,
		"workspaceId":    req.WorkspaceID,
		"dataAccountId":  dataID,
		"username":       req.Username,
		"role":           req.Role,
		"workspaceName":  workspaceName,
	})
}

func deleteWorkspaceUser(c *gin.Context) {
	ownerID, localID, ok := loginScope(c)
	if !ok {
		return
	}

	result, err := db.Exec(`
		DELETE FROM users
		WHERE id = ?
		  AND COALESCE(NULLIF(owner_account_id,0), account_id) = ?
		  AND (?=0 OR workspace_id=?)
		  AND role IN ('branch_admin', 'worker', 'workspace')
	`, c.Param("id"), ownerID, localID, localID)

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	if n, _ := result.RowsAffected(); n != 1 {
		c.JSON(http.StatusNotFound, gin.H{"error": "Логин не найден на этой точке."})
		return
	}

	c.Status(http.StatusOK)
}

// ── Мультидоступ: дать/убрать доступ пользователю к точке ──────────────────

// GET /workspace-access — список пользователей с доступами по всем точкам owner'а
func getWorkspaceAccess(c *gin.Context) {
	ownerID, localID, ok := loginScope(c)
	if !ok {
		return
	}
	rows, err := db.Query(`
		SELECT 
			uw.id, uw.user_id, u.username, uw.workspace_id, w.name, uw.role, uw.data_account_id
		FROM user_workspaces uw
		JOIN users u ON u.id = uw.user_id
		JOIN workspaces w ON w.id = uw.workspace_id
		WHERE uw.owner_account_id = ?
		  AND (?=0 OR uw.workspace_id=?)
		ORDER BY u.username, w.name
	`, ownerID, localID, localID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	list := []gin.H{}
	for rows.Next() {
		var id, userID, wsID, dataID int
		var username, wsName, role string
		rows.Scan(&id, &userID, &username, &wsID, &wsName, &role, &dataID)
		list = append(list, gin.H{
			"id": id, "userId": userID, "username": username,
			"workspaceId": wsID, "workspaceName": wsName,
			"role": role, "dataAccountId": dataID,
		})
	}
	c.JSON(http.StatusOK, list)
}

// POST /workspace-access — дать пользователю доступ к точке
func grantWorkspaceAccess(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	ownerID := ownerAccountID(c)
	var req struct {
		UserID      int    `json:"userId"`
		WorkspaceID int    `json:"workspaceId"`
		Role        string `json:"role"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.Role == "" {
		req.Role = "branch_admin"
	}
	// Проверяем что workspace принадлежит этому owner
	var wsName string
	err := db.QueryRow(`SELECT name FROM workspaces WHERE id = ? AND account_id = ?`, req.WorkspaceID, ownerID).Scan(&wsName)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Точка не найдена"})
		return
	}
	// Проверяем что пользователь принадлежит этому owner
	var username string
	err = db.QueryRow(`SELECT username FROM users WHERE id = ? AND (owner_account_id = ? OR account_id = ?)`, req.UserID, ownerID, ownerID).Scan(&username)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Пользователь не найден"})
		return
	}
	dataID := workspaceDataAccountID(ownerID, req.WorkspaceID)
	now := time.Now().Format(time.RFC3339)
	_, err = db.Exec(`
		INSERT OR REPLACE INTO user_workspaces(user_id, owner_account_id, workspace_id, data_account_id, role, created_at)
		VALUES(?, ?, ?, ?, ?, ?)
	`, req.UserID, ownerID, req.WorkspaceID, dataID, req.Role, now)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"userId": req.UserID, "username": username,
		"workspaceId": req.WorkspaceID, "workspaceName": wsName,
		"role": req.Role, "dataAccountId": dataID,
	})
}

// DELETE /workspace-access/:id — убрать доступ
func revokeWorkspaceAccess(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	ownerID := ownerAccountID(c)
	id := c.Param("id")
	_, err := db.Exec(`
		DELETE FROM user_workspaces WHERE id = ? AND owner_account_id = ?
	`, id, ownerID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.Status(http.StatusOK)
}

// GET /my-workspaces — список точек к которым у пользователя есть доступ (для экрана выбора)
func getMyWorkspaces(c *gin.Context) {
	u, ok := currentUser(c)
	if !ok {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		return
	}
	// owner видит все точки компании
	if u.Role == "owner" {
		rows, err := db.Query(`
			SELECT id, account_id, name, IFNULL(is_main,0), created_at
			FROM workspaces WHERE account_id = ? ORDER BY is_main DESC, id
		`, u.OwnerAccountID)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		defer rows.Close()
		list := []gin.H{}
		for rows.Next() {
			var id, accID, isMain int
			var name, createdAt string
			rows.Scan(&id, &accID, &name, &isMain, &createdAt)
			dataID := workspaceDataAccountID(accID, id)
			list = append(list, gin.H{
				"id": id, "name": name, "isMain": isMain == 1,
				"dataAccountId": dataID, "role": "owner",
			})
		}
		c.JSON(http.StatusOK, list)
		return
	}
	query := `
		SELECT uw.workspace_id, w.name, IFNULL(w.is_main,0), uw.data_account_id, uw.role
		FROM user_workspaces uw
		JOIN workspaces w ON w.id = uw.workspace_id
		WHERE uw.user_id = ?
		ORDER BY w.is_main DESC, w.name
	`
	if cashierWorker(u) {
		// The login's original point is stored on users, independently of
		// additional grants. Do not lose it when the first grant is added.
		query = `SELECT w.id, w.name, IFNULL(w.is_main,0), w.account_id*100000+w.id, 'worker'
			FROM users u JOIN workspaces w ON w.account_id=COALESCE(NULLIF(u.owner_account_id,0),u.account_id)
			WHERE u.id=? AND (w.id=u.workspace_id OR EXISTS(
				SELECT 1 FROM user_workspaces uw WHERE uw.user_id=u.id AND uw.owner_account_id=w.account_id
				AND uw.workspace_id=w.id AND uw.data_account_id=w.account_id*100000+w.id
				AND uw.role IN ('worker','workspace')))
			ORDER BY w.is_main DESC, w.name`
	}
	rows, err := db.Query(query, u.ID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	list := []gin.H{}
	for rows.Next() {
		var wsID, isMain, dataID int
		var name, role string
		if err := rows.Scan(&wsID, &name, &isMain, &dataID, &role); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось прочитать список точек."})
			return
		}
		list = append(list, gin.H{
			"id": wsID, "name": name, "isMain": isMain == 1,
			"dataAccountId": dataID, "role": role,
		})
	}
	// Фолбэк — старый workspace_id если нет записей в user_workspaces
	if len(list) == 0 && u.WorkspaceID > 0 && !cashierWorker(u) {
		var wsName string
		_ = db.QueryRow(`SELECT name FROM workspaces WHERE id = ?`, u.WorkspaceID).Scan(&wsName)
		list = append(list, gin.H{
			"id": u.WorkspaceID, "name": wsName, "isMain": false,
			"dataAccountId": u.DataAccountID, "role": u.Role,
		})
	}
	c.JSON(http.StatusOK, list)
}

// ── Права доступа к страницам ────────────────────────────────────────────────

// GET /user-permissions — список прав всех пользователей
func getUserPermissions(c *gin.Context) {
	ownerID := ownerAccountID(c)
	rows, err := db.Query(`
		SELECT up.id, up.user_id, u.username, up.workspace_id,
		       IFNULL(w.name,''), up.pages
		FROM user_permissions up
		JOIN users u ON u.id = up.user_id
		LEFT JOIN workspaces w ON w.id = up.workspace_id
		WHERE up.owner_account_id = ?
		ORDER BY u.username
	`, ownerID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()
	list := []gin.H{}
	for rows.Next() {
		var id, userID, wsID int
		var username, wsName, pages string
		rows.Scan(&id, &userID, &username, &wsID, &wsName, &pages)
		list = append(list, gin.H{
			"id": id, "userId": userID, "username": username,
			"workspaceId": wsID, "workspaceName": wsName, "pages": pages,
		})
	}
	c.JSON(http.StatusOK, list)
}

// GET /user-permissions/my — права текущего пользователя
func getMyPermissions(c *gin.Context) {
	u, ok := currentUser(c)
	if !ok {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		return
	}
	// owner — всегда полный доступ без ограничений
	if u.Role == "owner" {
		c.JSON(http.StatusOK, gin.H{"pages": []string{"*"}, "full": true})
		return
	}
	// Администратор точки — полный доступ в рамках своей точки
	// (управление самим аккаунтом/точками всё равно скрыто на фронте).
	if u.Role == "branch_admin" || u.Role == "admin" {
		c.JSON(http.StatusOK, gin.H{"pages": []string{"*"}, "full": true})
		return
	}
	var pages string
	wsID := u.WorkspaceID
	err := db.QueryRow(`
		SELECT IFNULL(pages, '[]') FROM user_permissions
		WHERE user_id = ? AND workspace_id = ?
	`, u.ID, wsID).Scan(&pages)
	if err != nil {
		// Нет записи — стандартный набор кассира: касса, к оплате, долги, расходы.
		// Владелец может ограничить через вкладку «Права».
		c.JSON(http.StatusOK, gin.H{"pages": []string{"/pos", "/pending-payments", "/debts", "/expenses"}, "full": false})
		return
	}
	c.JSON(http.StatusOK, gin.H{"pages": pages, "full": false})
}

// PUT /user-permissions/:userId — установить права пользователю
func setUserPermissions(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	ownerID := ownerAccountID(c)
	userID := c.Param("userId")

	var req struct {
		WorkspaceID int      `json:"workspaceId"`
		Pages       []string `json:"pages"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// Проверяем что пользователь принадлежит этому owner
	var username string
	err := db.QueryRow(`SELECT username FROM users WHERE id = ? AND (owner_account_id = ? OR account_id = ?)`,
		userID, ownerID, ownerID).Scan(&username)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Пользователь не найден"})
		return
	}

	pagesJSON, _ := json.Marshal(req.Pages)
	now := time.Now().Format(time.RFC3339)

	_, err = db.Exec(`
		INSERT INTO user_permissions(user_id, owner_account_id, workspace_id, pages, updated_at)
		VALUES(?, ?, ?, ?, ?)
		ON CONFLICT(user_id, workspace_id) DO UPDATE SET pages=excluded.pages, updated_at=excluded.updated_at
	`, userID, ownerID, req.WorkspaceID, string(pagesJSON), now)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.JSON(http.StatusOK, gin.H{
		"userId": userID, "username": username,
		"workspaceId": req.WorkspaceID, "pages": req.Pages,
	})
}
