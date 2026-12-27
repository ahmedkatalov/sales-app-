package main

import (
	"github.com/gin-gonic/gin"
	"net/http"
	"strings"
	"time"
)

func getEmployees(c *gin.Context) {
	u, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	filter := 0
	if cashierWorker(u) {
		filter = u.ID
	} else if c.Query("userId") != "" {
		filter = parsePositiveInt(c.Query("userId"))
		if filter <= 0 || !canAssignCashier(u.OwnerAccountID, point, filter) {
			c.JSON(400, gin.H{"error": "Выберите логин работников этой точки."})
			return
		}
	}
	c.Header("Cache-Control", "no-store")
	rows, err := db.Query(`
		SELECT id, account_id, name, IFNULL(password, ''), user_id
		FROM employees
		WHERE account_id = ? AND (?=0 OR user_id IN (0,?))
		ORDER BY name,id
	`, point, filter, filter)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Employee{}

	for rows.Next() {
		var e Employee
		var pass string
		if err := rows.Scan(&e.ID, &e.AccountID, &e.Name, &pass, &e.UserID); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		e.HasPassword = pass != ""
		e.Password = "" // никогда не отдаём наружу
		list = append(list, e)
	}

	c.JSON(http.StatusOK, list)
}

func createEmployee(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	u, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	var e Employee

	if err := c.ShouldBindJSON(&e); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	e.Name = strings.Join(strings.Fields(e.Name), " ")
	if e.Name == "" || len([]rune(e.Name)) > 100 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите имя кассира до 100 символов."})
		return
	}

	e.AccountID = point
	if !canAssignCashier(u.OwnerAccountID, point, e.UserID) {
		c.JSON(400, gin.H{"error": "Выберите логин работников этой точки."})
		return
	}

	// Пароль продавца опционален. Если задан — храним хэш.
	hashed := ""
	if pass := strings.TrimSpace(e.Password); pass != "" {
		h, err := hashPassword(pass)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "не удалось сохранить пароль"})
			return
		}
		hashed = h
	}

	res, err := db.Exec(`
		INSERT INTO employees(account_id, name, password, created_at, user_id)
		SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
			SELECT 1 FROM employees WHERE account_id=? AND name=? AND (?=0 OR user_id IN (0,?))
		)
	`, e.AccountID, e.Name, hashed, time.Now().Format(time.RFC3339), e.UserID, point, e.Name, e.UserID, e.UserID)

	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Не удалось создать кассу. Проверьте имя."})
		return
	}
	if n, _ := res.RowsAffected(); n != 1 {
		c.JSON(409, gin.H{"error": "Такая касса уже есть. Выберите другое имя или привяжите существующую кассу."})
		return
	}

	id, _ := res.LastInsertId()
	e.ID = int(id)
	e.HasPassword = hashed != ""
	e.Password = ""

	c.JSON(http.StatusOK, e)
}

// PUT /employees/:id/password — задать/сменить/убрать пароль продавца (пустой = убрать)
func setEmployeePassword(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	_, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	hashed := ""
	if pass := strings.TrimSpace(req.Password); pass != "" {
		h, err := hashPassword(pass)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "не удалось сохранить пароль"})
			return
		}
		hashed = h
	}

	if res, err := db.Exec(`UPDATE employees SET password = ? WHERE id = ? AND account_id = ?`,
		hashed, c.Param("id"), point); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	} else if n, _ := res.RowsAffected(); n != 1 {
		c.JSON(404, gin.H{"error": "Касса не найдена на этой точке."})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "hasPassword": hashed != ""})
}

// POST /employees/:id/verify — проверить пароль при выборе профиля продавца
func verifyEmployeePassword(c *gin.Context) {
	u, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	var stored string
	err := db.QueryRow(`SELECT IFNULL(password, '') FROM employees WHERE id = ? AND account_id = ? AND (? OR user_id IN (0,?))`,
		c.Param("id"), point, !cashierWorker(u), u.ID).Scan(&stored)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "Продавец не найден"})
		return
	}

	// Нет пароля — вход свободный
	if stored == "" {
		c.JSON(http.StatusOK, gin.H{"ok": true})
		return
	}

	// Важно: при неверном пароле НЕ возвращаем 401 — иначе фронтенд
	// сбросит сессию и разлогинит всё устройство. Отдаём 200 {ok:false}.
	if !checkPassword(stored, strings.TrimSpace(req.Password)) {
		c.JSON(http.StatusOK, gin.H{"ok": false, "error": "Неверный пароль"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

func deleteEmployee(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	_, point, ok := cashierPoint(c)
	if !ok {
		return
	}
	res, err := db.Exec(`DELETE FROM employees WHERE id = ? AND account_id = ?`, c.Param("id"), point)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	if n, _ := res.RowsAffected(); n != 1 {
		c.JSON(404, gin.H{"error": "Касса не найдена на этой точке."})
		return
	}
	c.Status(http.StatusOK)
}

func getCards(c *gin.Context) {
	rows, err := db.Query(`
		SELECT id, account_id, name, owner
		FROM cards
		WHERE account_id = ? AND IFNULL(archived,0) = 0
		ORDER BY id DESC
	`, accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	defer rows.Close()

	list := []Card{}

	for rows.Next() {
		var card Card
		if err := rows.Scan(&card.ID, &card.AccountID, &card.Name, &card.Owner); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		list = append(list, card)
	}

	c.JSON(http.StatusOK, list)
}

func createCard(c *gin.Context) {
	var card Card

	if err := c.ShouldBindJSON(&card); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	card.Name = strings.TrimSpace(card.Name)
	if card.Name == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "card name required"})
		return
	}

	// Всегда берём точку из сессии — не доверяем accountId из тела запроса
	// (иначе можно было бы создать карту в чужой точке).
	card.AccountID = accountID(c)

	res, err := db.Exec(`
		INSERT INTO cards(account_id, name, owner, created_at)
		VALUES(?, ?, ?, ?)
	`, card.AccountID, card.Name, card.Owner, time.Now().Format(time.RFC3339))

	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	id, _ := res.LastInsertId()
	card.ID = int(id)

	c.JSON(http.StatusOK, card)
}

func deleteCard(c *gin.Context) {
	// Мягкое удаление: прячем карту из выбора, но строка остаётся — прошлые
	// продажи по ней (JOIN по card_id) сохраняют название карты в отчётах.
	_, err := db.Exec(`UPDATE cards SET archived = 1 WHERE id = ? AND account_id = ?`, c.Param("id"), accountID(c))
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	c.Status(http.StatusOK)
}
