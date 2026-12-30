package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func posExpenseAPI(t *testing.T) *gin.Engine {
	t.Helper()
	r := stockRouter(t)
	wsExec(t, db, `INSERT INTO employees(id, account_id, name, user_id) VALUES
		(7,101,'Ахмед',11),(8,101,'Магомед',11),(9,102,'Другая точка',0),(10,101,'Другой логин',12)`)
	r.POST("/cash/open", openCashShift)
	r.GET("/cash/current", getCurrentCashShift)
	r.POST("/cash/close", closeCashShift)
	r.POST("/global-expenses", createGlobalExpense)
	r.GET("/global-expenses", getGlobalExpenses)
	r.POST("/global-expenses/:id/photo", uploadExpensePhoto)
	return r
}

func TestPOSExpenseReconcilesAndRetries(t *testing.T) {
	r := posExpenseAPI(t)
	const body = `{"shiftId":1,"clientRef":"expense-1","employeeId":7,"employeeName":"Чужое имя","name":" Салфетки ","paymentSource":"cash","amount":10.01,"purchaseRef":"manual"}`
	var problem struct{ Code string }
	stockRequest(t, r, "POST", "/global-expenses", body, 409, &problem)
	if problem.Code != "shift_required" {
		t.Fatal(problem)
	}
	stockRequest(t, r, "POST", "/cash/open", `{"openingCash":100.10,"employeeId":7}`, 200, nil)
	var e GlobalExpense
	stockRequest(t, r, "POST", "/global-expenses", body, 200, &e)
	if e.ID == 0 || e.EmployeeID != 7 || e.EmployeeName != "Ахмед" || e.Name != "Салфетки" || e.PurchaseRef != "" || e.AccountID != 101 {
		t.Fatalf("unexpected expense: %+v", e)
	}
	originalRoot := expenseUploadsRoot
	expenseUploadsRoot = t.TempDir()
	t.Cleanup(func() { expenseUploadsRoot = originalRoot })
	stockRequest(t, r, "POST", fmt.Sprintf("/global-expenses/%d/photo", e.ID), `{"photo":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}`, 200, nil)
	wsExec(t, db, `UPDATE employees SET name='Переименован' WHERE id=7`)
	var retry GlobalExpense
	stockRequest(t, r, "POST", "/global-expenses", body, 200, &retry)
	if retry.ID != e.ID || retry.EmployeeName != e.EmployeeName || !retry.HasPhoto {
		t.Fatalf("retry lost original expense: %+v", retry)
	}
	stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, "10.01", "11.01", 1), 409, &problem)
	if problem.Code != "expense_changed" {
		t.Fatal(problem)
	}
	for _, source := range []string{"card", "owner"} {
		stockRequest(t, r, "POST", "/global-expenses", fmt.Sprintf(`{"shiftId":1,"employeeId":8,"name":"Закупка","paymentSource":%q,"amount":31.50}`, source), 200, nil)
	}
	var current struct{ Shift cashShiftView }
	stockRequest(t, r, "GET", "/cash/current", "", 200, &current)
	if current.Shift.Expected != 90.09 || current.Shift.CashExpenses != 10.01 || current.Shift.CashOut != 0 ||
		wsCount(t, db, "SELECT COUNT(*) FROM cash_movements") != 0 || wsCount(t, db, "SELECT COUNT(*) FROM global_expenses WHERE shift_id=1") != 3 {
		t.Fatalf("wrong cash total: %+v", current.Shift)
	}
	var closed cashShiftView
	stockRequest(t, r, "POST", "/cash/close", `{"shiftId":1,"expectedCash":90.09,"countedCash":90.09,"employeeId":7}`, 200, &closed)
	if closed.CashExpenses != 10.01 || closed.Difference != 0 {
		t.Fatal(closed)
	}
	stockRequest(t, r, "POST", "/cash/open", `{"openingCash":19,"employeeId":7}`, 200, nil)
	stockRequest(t, r, "POST", "/global-expenses", body, 200, &retry)
	stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, "expense-1", "other", 1), 409, nil)
	stockRequest(t, r, "GET", "/cash/current", "", 200, &current)
	if retry.ID != e.ID || current.Shift.Expected != 19 || current.Shift.CashExpenses != 0 {
		t.Fatalf("old request reached new shift: %+v", current.Shift)
	}
	wsExec(t, db, "DELETE FROM employees WHERE id=7")
	var entries []GlobalExpense
	stockRequest(t, r, "GET", "/global-expenses", "", 200, &entries)
	if len(entries) != 3 || entries[2].EmployeeName != e.EmployeeName || !entries[2].HasPhoto {
		t.Fatal(entries)
	}
}

func TestPOSExpenseAccessAndExpiry(t *testing.T) {
	r := posExpenseAPI(t)
	stockRequest(t, r, "POST", "/cash/open", `{"openingCash":100,"employeeId":7}`, 200, nil)
	const body = `{"shiftId":1,"name":"Молоко","amount":1.20,"employeeId":7}`
	for _, id := range []int{0, 9, 10} {
		var rejected struct{ Code string }
		stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, ":7}", fmt.Sprintf(":%d}", id), 1), 409, &rejected)
		if rejected.Code != "cashier_required" {
			t.Fatal(rejected)
		}
	}
	stockRequest(t, r, "POST", "/global-expenses?accountId=102", body, 403, nil)
	stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, "1.20", "1.205", 1), 400, nil)
	stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, "1.20", "0", 1), 400, nil)
	stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, "Молоко", " ", 1), 400, nil)
	stockRequest(t, r, "POST", "/global-expenses", strings.Replace(body, "1.20", `1.20,"paymentSource":"other"`, 1), 400, nil)
	wsExec(t, db, `INSERT INTO user_permissions(user_id,owner_account_id,workspace_id,pages) VALUES(11,1,0,'["/pos"]')`)
	stockRequest(t, r, "POST", "/global-expenses", body, 403, nil)
	wsExec(t, db, `UPDATE user_permissions SET pages='["/pos","/expenses"]' WHERE user_id=11`)
	wsExec(t, db, "UPDATE cash_shifts SET opened_at=?", time.Now().AddDate(0, 0, -2).Format(time.RFC3339))
	stockRequest(t, r, "POST", "/global-expenses", body, 409, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM global_expenses") != 0 {
		t.Fatal("invalid expense was recorded")
	}
	wsExec(t, db, "UPDATE cash_shifts SET opened_at=?", time.Now().Format(time.RFC3339))
	stockRequest(t, r, "POST", "/global-expenses", body, 200, nil)
	wsExec(t, db, "UPDATE users SET role='branch_admin' WHERE id=11")
	var e GlobalExpense
	stockRequest(t, r, "POST", "/global-expenses", `{"shiftId":1,"name":"Молоко","amount":1.20}`, 200, &e)
	if e.EmployeeName != "Администратор" {
		t.Fatal(e)
	}
}

func TestPOSExpenseLegacyJournal(t *testing.T) {
	r := posExpenseAPI(t)
	wsExec(t, db, "DROP INDEX idx_global_expenses_client_ref")
	for _, column := range []string{"shift_id", "client_ref", "employee_name"} {
		wsExec(t, db, "ALTER TABLE global_expenses DROP COLUMN "+column)
	}
	wsExec(t, db, `INSERT INTO global_expenses(account_id,employee_id,name,amount,type,category,comment,created_at)
		VALUES (101,7,'Салфетки',100,'Уборка','household','','2020-01-01')`)
	createTables()
	createTables()
	// Без shiftId прежний журнал работает и при закрытой смене.
	stockRequest(t, r, "POST", "/global-expenses", `{"employeeId":8,"employeeName":"Тест","name":"Вода","amount":10.005}`, 200, nil)
	var entries []GlobalExpense
	stockRequest(t, r, "GET", "/global-expenses", "", 200, &entries)
	if len(entries) != 2 || entries[0].Amount != 10.01 || entries[0].EmployeeName != "Магомед" ||
		entries[1].Amount != 100 || entries[1].EmployeeName != "Ахмед" {
		t.Fatal(entries)
	}
}
