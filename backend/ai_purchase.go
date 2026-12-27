package main

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// One confirmation is one transaction. Reusing the draft's purchaseRef after
// losing the HTTP response must not create another set of lots or expense.
func applyAssistantPurchase(c *gin.Context) {
	a, ok := assistantPoint(c)
	if !ok {
		return
	}
	if !a.can("/warehouse") || !a.can("/expenses") {
		c.JSON(http.StatusForbidden, gin.H{"error": "Для закупки нужен доступ к складу и расходам."})
		return
	}
	var req struct {
		Items         []WarehouseItem `json:"items"`
		PurchaseRef   string          `json:"purchaseRef"`
		EmployeeID    int             `json:"employeeId"`
		PaymentSource string          `json:"paymentSource"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2<<20)
	if c.ShouldBindJSON(&req) != nil || strings.TrimSpace(req.PurchaseRef) == "" || len(req.PurchaseRef) > 128 ||
		len(req.Items) == 0 || len(req.Items) > 300 || assistantPayment(req.PaymentSource) == "" {
		c.JSON(400, gin.H{"error": "Проверьте накладную и источник оплаты. Допустимо до 300 строк."})
		return
	}
	ref := strings.TrimSpace(req.PurchaseRef)
	failed := gin.H{"error": "Не удалось записать закупку. Изменения отменены."}
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		c.JSON(500, failed)
		return
	}
	defer tx.Rollback()
	var used bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM stock_batches WHERE account_id=? AND purchase_ref=?)
 OR EXISTS(SELECT 1 FROM global_expenses WHERE account_id=? AND purchase_ref=?)`, a.account, ref, a.account, ref).Scan(&used); err != nil {
		c.JSON(500, failed)
		return
	}
	if used {
		c.JSON(409, gin.H{"error": "Эта закупка уже была записана. Проверьте склад и расходы."})
		return
	}
	if req.EmployeeID != 0 {
		var active bool
		if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM employees WHERE id=? AND account_id=?)`, req.EmployeeID, a.account).Scan(&active); err != nil {
			c.JSON(500, failed)
			return
		}
		if !active {
			c.JSON(409, gin.H{"error": "Выберите сотрудника текущей точки."})
			return
		}
	}

	now := time.Now().Format(time.RFC3339)
	var cents int64
	var lines []string
	var saved []WarehouseItem
	for i, item := range req.Items {
		item.Name = importName(item.Name)
		if item.ID < 0 || item.Name == "" || (!isPieceUnit(item.Unit) && !isBaseWeightOrVolumeUnit(item.Unit)) ||
			item.Quantity <= 0 || item.Price <= 0 || !validCashAmount(item.Price) ||
			item.PackagingQuantity < 0 || item.LossPercent > 100 || cents > maxSaleCents-moneyCents(item.Price) {
			c.JSON(400, gin.H{"error": fmt.Sprintf("Проверьте название, количество и сумму в строке %d.", i+1)})
			return
		}
		if item.ID > 0 {
			var name, unit string
			err := tx.QueryRow(`SELECT name,unit FROM warehouse_items WHERE id=? AND account_id=?
 AND IFNULL(hidden,0)=0 AND IFNULL(deleted,0)=0`, item.ID, a.account).Scan(&name, &unit)
			if err != nil || !strings.EqualFold(importName(name), item.Name) || unit != item.Unit {
				c.JSON(409, gin.H{"error": fmt.Sprintf("Позиция в строке %d изменилась или недоступна на этой точке. Обновите склад.", i+1)})
				return
			}
		}
		// The draft shows quantities already converted to the inventory unit.
		item.PurchaseUnit, item.PurchaseUnitSnake, item.PurchaseRef = item.Unit, "", ref
		result, status, err := saveWarehousePurchaseTx(tx, a.account, item.ID, item, now)
		if err != nil {
			if status >= 500 {
				c.JSON(status, failed)
			} else {
				c.JSON(status, gin.H{"error": fmt.Sprintf("Строка %d. %s", i+1, err.Error())})
			}
			return
		}
		saved = append(saved, result)
		cents += moneyCents(item.Price)
		lines = append(lines, result.Name+" · "+aiQuantity(item.Quantity, item.Unit)+" · "+aiReportRub(item.Price))
	}
	expense := GlobalExpense{AccountID: a.account, EmployeeID: req.EmployeeID, Category: "products", Type: "Закупка сырья",
		Name: "Закупка сырья", Amount: float64(cents) / 100, PaymentSource: req.PaymentSource, PurchaseRef: ref, CreatedAt: now, Comment: strings.Join(lines, " | ")}
	if len(saved) == 1 {
		expense.Name = "Закупка: " + saved[0].Name
	}
	if err := insertGlobalExpense(tx, &expense); err != nil {
		c.JSON(500, failed)
		return
	}
	if err := tx.Commit(); err != nil {
		c.JSON(500, failed)
		return
	}
	for i, item := range saved {
		if req.Items[i].ID == 0 {
			linkUnlinkedRecipes(a.account, item.ID, item.Name)
		}
	}
	c.JSON(200, gin.H{"items": saved, "expense": expense})
}
