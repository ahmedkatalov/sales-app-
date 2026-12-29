package main

import (
	"database/sql"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// DELETE /sales/:id отменяет ошибочный чек только в учёте точки.
// Сохраняем исходную продажу, позиции, client_ref и сведения о передаче:
// повтор сетевого запроса не должен снова пробить удалённый чек.
func voidSale(c *gin.Context) {
	if !requireOwner(c) {
		return
	}
	userID := c.GetInt("authedUserID")
	point, id := accountID(c), parsePositiveInt(c.Param("id"))
	requested := requestedDataAccountID(c)
	if userID <= 0 || point <= 0 || (requested > 0 && requested != point) {
		c.JSON(http.StatusForbidden, gin.H{"error": "Выберите свою торговую точку."})
		return
	}
	if id == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверный номер чека."})
		return
	}
	fail := func(err error) {
		log.Printf("void sale %d in point %d: %v", id, point, err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось удалить чек. Обновите список и проверьте продажу."})
	}
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		fail(err)
		return
	}
	defer tx.Rollback()

	var payment, createdAt, month, voidedAt string
	err = tx.QueryRow(`SELECT payment_type, IFNULL(created_at,''), ledger_month, voided_at
		FROM sales WHERE account_id=? AND id=?`, point, id).Scan(&payment, &createdAt, &month, &voidedAt)
	if errors.Is(err, sql.ErrNoRows) {
		c.JSON(http.StatusNotFound, gin.H{"error": "Чек не найден в этой точке."})
		return
	}
	if err != nil {
		fail(err)
		return
	}
	if voidedAt != "" {
		c.JSON(http.StatusOK, gin.H{"ok": true, "alreadyVoided": true})
		return
	}

	now := time.Now()
	state, err := readReceiptDelivery(c.Request.Context(), tx, point, id)
	if err != nil {
		fail(err)
		return
	}
	if state.status == "sending" && time.Unix(state.updatedAt, 0).Add(receiptClaimTTL).After(now) {
		c.JSON(http.StatusConflict, gin.H{"error": "Идёт передача чека в программу ККТ. Дождитесь результата."})
		return
	}
	if (state.locked || state.status == "sent" || state.status == "sending") && c.Query("bridgeChecked") != "1" {
		c.JSON(http.StatusConflict, gin.H{"code": "receipt_bridge", "error": "Программа ККТ могла получить чек. Проверьте его там. Удаление в Okvion не отменит чек в ККТ."})
		return
	}

	var printing bool
	err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM receipt_print_jobs
		WHERE account_id=? AND sale_id=? AND status='claimed' AND updated_at>?)`,
		point, id, now.Unix()-stationClaimSeconds).Scan(&printing)
	if err != nil {
		fail(err)
		return
	}
	if printing {
		c.JSON(http.StatusConflict, gin.H{"error": "Станция печатает этот чек. Дождитесь окончания печати."})
		return
	}
	if _, err = tx.Exec(`UPDATE receipt_print_jobs SET status='failed', updated_at=?
		WHERE account_id=? AND sale_id=? AND status='queued'`, now.Unix(), point, id); err != nil {
		fail(err)
		return
	}

	if payment == "debt" {
		// Погашения общие для клиента. Их нельзя удалять вместе с чеком
		// или оставлять больше платежей, чем сумма оставшихся долгов.
		res, err := tx.Exec(`UPDATE debts SET status='voided'
			WHERE account_id=? AND sale_id=? AND status='open'
			  AND ROUND(amount,2) <= (SELECT `+debtBalanceSQL+` FROM debt_customers dc
				WHERE dc.account_id=debts.account_id AND dc.id=debts.customer_id)`, point, id)
		if err != nil {
			fail(err)
			return
		}
		n, err := res.RowsAffected()
		if err != nil {
			fail(err)
			return
		}
		if n != 1 {
			c.JSON(http.StatusConflict, gin.H{"error": "Долг по чеку уже погашен частично или полностью либо изменён. Проверьте платежи клиента в разделе «Долги»."})
			return
		}
	}

	stamp := now.Format(time.RFC3339)
	stockReview, err := restoreSaleStockTx(tx, point, id, stamp, month == "")
	if errors.Is(err, sql.ErrNoRows) {
		c.JSON(http.StatusConflict, gin.H{"error": "Не удалось вернуть сырьё в исходные партии. Проверьте склад. Чек не удалён."})
		return
	}
	if err != nil {
		fail(err)
		return
	}
	ledgerReview, err := reverseSaleLedgerTx(tx, point, id, createdAt, month)
	if err != nil {
		fail(err)
		return
	}
	var warnings []string
	if stockReview {
		warnings = append(warnings, "Для старого чека не удалось точно определить партии. Склад не изменён. Сверьте остатки вручную.")
	}
	if ledgerReview {
		warnings = append(warnings, "Некоторые строки отчёта за месяц не удалось пересчитать. Сверьте количество и суммы.")
	}
	if payment == "cash" {
		// Сверка при закрытии — снимок фактической кассы на тот момент.
		// Ожидаемые наличные открытой смены вычисляются по active_sales.
		var closed bool
		err := tx.QueryRow(`SELECT IFNULL((SELECT status='closed' FROM cash_shifts
			WHERE account_id=? AND sale_start_id<? AND datetime(opened_at)<=datetime(?)
			  AND (status='open' OR datetime(closed_at)>=datetime(?))
			ORDER BY id DESC LIMIT 1),0)`, point, id, createdAt, createdAt).Scan(&closed)
		if err != nil {
			fail(err)
			return
		}
		if closed {
			warnings = append(warnings, "Чек исключён из продаж. Итоги сверки уже закрытой смены сохранены без изменений.")
		}
	}

	res, err := tx.Exec(`UPDATE sales SET voided_at=?, voided_by=? WHERE account_id=? AND id=? AND voided_at=''`,
		stamp, userID, point, id)
	if err != nil {
		fail(err)
		return
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		c.JSON(http.StatusConflict, gin.H{"error": "Чек уже изменён. Обновите список."})
		return
	}
	if err := tx.Commit(); err != nil {
		fail(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "stockReview": stockReview, "warning": strings.Join(warnings, " ")})
}
