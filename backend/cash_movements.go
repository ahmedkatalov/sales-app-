package main

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
)

type shiftMovement struct {
	ID        int     `json:"id"`
	Type      string  `json:"type"`
	Amount    float64 `json:"amount"`
	By        string  `json:"by"`
	Note      string  `json:"note"`
	CreatedAt string  `json:"createdAt"`
}

// GET /cash/shift/movements — расшифровка внесений и изъятий при сверке.
// Загружается только по запросу кассира, отдельно от опроса остатка.
func getShiftMovements(c *gin.Context) {
	accID, ok := businessDayPoint(c)
	if !ok {
		return
	}
	id, err := strconv.Atoi(c.Query("shiftId"))
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите смену."})
		return
	}
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось проверить кассу."})
		return
	}
	defer tx.Rollback()
	day, err := readCashDay(tx, accID, time.Now())
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось проверить смену."})
		return
	}
	if day.shiftID != id {
		c.JSON(http.StatusConflict, gin.H{"code": "shift_required", "error": errCashShiftRequired.Error()})
		return
	}
	failed := gin.H{"error": "Не удалось загрузить внесения и изъятия."}
	rows, err := tx.Query(`SELECT id,type,amount,IFNULL(created_by,''),IFNULL(note,''),IFNULL(created_at,'')
		FROM cash_movements WHERE account_id=? AND shift_id=? AND type IN ('in','out')
		AND (NULLIF(created_at,'') IS NULL OR datetime(created_at)<=datetime(?))
		ORDER BY id DESC`, accID, id, day.now.Format(time.RFC3339))
	if err != nil {
		c.JSON(http.StatusInternalServerError, failed)
		return
	}
	defer rows.Close()
	list := []shiftMovement{}
	for rows.Next() {
		var m shiftMovement
		if err := rows.Scan(&m.ID, &m.Type, &m.Amount, &m.By, &m.Note, &m.CreatedAt); err != nil {
			c.JSON(http.StatusInternalServerError, failed)
			return
		}
		list = append(list, m)
	}
	if rows.Err() != nil {
		c.JSON(http.StatusInternalServerError, failed)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, list)
}
