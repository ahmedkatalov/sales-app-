package main

import (
	"fmt"
	"testing"

	"github.com/gin-gonic/gin"
)

func cashierSaleRouter(t *testing.T) *gin.Engine {
	t.Helper()
	r := stockRouter(t)
	r.POST("/sales", createSale)
	r.GET("/sales", getSales)
	r.GET("/shift", getShiftSales)
	r.POST("/pending", createPendingSale)
	r.POST("/pending/:id/confirm", confirmPendingSale)
	r.GET("/report", getEmployeeAnalytics)
	wsExec(t, db, `INSERT INTO users(id, username, password, role, data_account_id)
		VALUES (12,'other-login','','worker',101)`)
	wsExec(t, db, `INSERT INTO employees(id, account_id, name, user_id) VALUES
		(7,101,'Ахмед',11),(8,101,'Магомед',11),(9,102,'Другая точка',0),(10,101,'Другой логин',12)`)
	return r
}

func TestCashierSaleAndReport(t *testing.T) {
	r := cashierSaleRouter(t)
	seedCheckoutShift(t, 101)
	wsExec(t, db, `INSERT INTO online_orders(id, account_id, status) VALUES(3,101,'accepted')`)
	const body = `{"clientRef":"first","onlineOrderId":3,"employeeId":%d,"employeeName":"Чужое имя","paymentType":"cash","items":[{"name":"Чай","qty":2,"price":90.05}]}`
	for _, id := range []int{0, 9, 10} {
		var rejected struct{ Code string }
		stockRequest(t, r, "POST", "/sales", fmt.Sprintf(body, id), 409, &rejected)
		if rejected.Code != "cashier_required" || wsCount(t, db, `SELECT COUNT(*) FROM sales`) != 0 ||
			wsCount(t, db, `SELECT COUNT(*) FROM online_orders WHERE status='accepted'`) != 1 {
			t.Fatal("invalid selection changed the sale or online order")
		}
	}
	var sale Sale
	stockRequest(t, r, "POST", "/sales", fmt.Sprintf(body, 7), 200, &sale)
	if sale.EmployeeID != 7 || sale.EmployeeName != "Ахмед" || sale.Total != 180.1 {
		t.Fatal(sale)
	}
	wsExec(t, db, `DELETE FROM employees WHERE id=7`)
	// A retry after switching the cashier still returns the original receipt.
	var retry Sale
	stockRequest(t, r, "POST", "/sales", fmt.Sprintf(body, 8), 200, &retry)
	if retry.ID != sale.ID || retry.EmployeeID != 7 || retry.EmployeeName != "Ахмед" {
		t.Fatal(retry)
	}
	stockRequest(t, r, "POST", "/sales", `{"employeeId":8,"paymentType":"cash","items":[{"name":"Кофе","price":150,"qty":1}]}`, 200, nil)
	var shift struct{ Sales []Sale }
	stockRequest(t, r, "GET", "/shift", "", 200, &shift)
	if len(shift.Sales) != 2 || shift.Sales[0].EmployeeName != "Магомед" || shift.Sales[1].EmployeeName != "Ахмед" {
		t.Fatal(shift.Sales)
	}
	wsExec(t, db, `UPDATE users SET role='branch_admin' WHERE id=11`)
	var report struct {
		Employees []struct {
			Name    string
			Orders  int
			Revenue float64
		}
		Totals struct {
			Orders  int
			Revenue float64
		}
	}
	stockRequest(t, r, "GET", "/report", "", 200, &report)
	if len(report.Employees) != 2 || report.Employees[0].Name != "Ахмед" || report.Employees[0].Orders != 1 ||
		report.Employees[0].Revenue != 180.1 || report.Employees[1].Name != "Магомед" || report.Employees[1].Revenue != 150 ||
		report.Totals.Revenue != 330.1 || report.Totals.Orders != 2 {
		t.Fatal(report)
	}
}

func TestCashierPendingPayment(t *testing.T) {
	r := cashierSaleRouter(t)
	seedCheckoutShift(t, 101)
	wsExec(t, db, `INSERT INTO online_orders(id, account_id, status) VALUES (10,101,'new')`)
	var order PendingSale
	stockRequest(t, r, "POST", "/pending", `{"onlineOrderId":10,"employeeId":7,"employeeName":"Магомед","items":[{"name":"Чай","qty":1,"price":110}]}`, 200, &order)
	if order.EmployeeName != "Ахмед" || order.EmployeeID != 7 {
		t.Fatal(order)
	}
	path := fmt.Sprintf("/pending/%d/confirm", order.ID)
	for _, id := range []int{0, 9, 10} {
		stockRequest(t, r, "POST", path, fmt.Sprintf(`{"employeeId":%d,"paymentType":"cash"}`, id), 409, nil)
	}
	if wsCount(t, db, `SELECT count(*) FROM pending_sales`) != 1 || wsCount(t, db, `SELECT count(*) FROM online_orders WHERE status='pending'`) != 1 {
		t.Fatal("rejected payment removed the pending order")
	}
	var paid Sale
	stockRequest(t, r, "POST", path, `{"employeeId":8,"employeeName":"Ахмед","paymentType":"cash"}`, 200, &paid)
	if paid.EmployeeID != 8 || paid.EmployeeName != "Магомед" || wsCount(t, db, `SELECT count(*) FROM online_orders WHERE status='done'`) != 1 {
		t.Fatal(paid)
	}
	var sales []Sale
	stockRequest(t, r, "GET", "/sales", "", 200, &sales)
	if len(sales) != 1 || sales[0].EmployeeID != 8 || sales[0].EmployeeName != "Магомед" {
		t.Fatal(sales)
	}
}

func TestCashierMigrationKeepsOriginalName(t *testing.T) {
	r := cashierSaleRouter(t)
	wsExec(t, db, `ALTER TABLE sales DROP COLUMN employee_name`)
	wsExec(t, db, `INSERT INTO sales(account_id, employee_id, payment_type, created_at) VALUES
		(101,7,'cash','2026-03-10T09:00:00Z'),(101,9,'cash','2026-03-10T09:30:00Z')`)
	createTables()
	wsExec(t, db, `UPDATE employees SET name='Новое имя' WHERE id=7`)
	createTables()
	wsExec(t, db, `DELETE FROM employees WHERE id=7`)
	var sales []Sale
	stockRequest(t, r, "GET", "/sales", "", 200, &sales)
	if len(sales) != 2 || sales[0].EmployeeName != "" || sales[1].EmployeeName != "Ахмед" {
		t.Fatal(sales)
	}
}

func TestCashierHistoryByID(t *testing.T) {
	r := cashierSaleRouter(t)
	const path = "/report?from=2026-03-10&to=2026-03-10"
	stockRequest(t, r, "GET", path+"&employeeId=7", "", 403, nil)
	wsExec(t, db, `UPDATE users SET role='branch_admin' WHERE id=11`)
	wsExec(t, db, `DELETE FROM employees WHERE id=7`)
	wsExec(t, db, `UPDATE employees SET name='Ахмед' WHERE id=8`)
	wsExec(t, db, `INSERT INTO sales(id,account_id,employee_id,employee_name,payment_type,total,created_at) VALUES
		(1,101,7,'Ахмед','cash',100.05,'2026-03-10T12:00:00'),
		(2,101,8,'Ахмед','transfer',200.5,'2026-03-10T13:00:00'),
		(3,101,7,'Старое имя','debt',60.2,'2026-03-10T11:00:00'),
		(4,101,0,'Владелец','cash',10,'2026-03-10T12:00:00'),
		(5,102,7,'Ахмед','cash',100,'2026-03-10T12:00:00'),
		(6,101,7,'Ахмед','cash',100,'2026-03-08T12:00:00')`)
	wsExec(t, db, `INSERT INTO sale_items(sale_id,name,qty,price) VALUES (1,'Чай',1,70),(1,'Лимон',1,30.05)`)
	var report struct {
		Employees []struct {
			ID, Orders                    int
			Name                          string
			Deleted                       bool
			Revenue, Cash, Transfer, Debt float64
		}
		Totals struct {
			Orders  int
			Revenue float64
		}
	}
	stockRequest(t, r, "GET", path, "", 200, &report)
	if len(report.Employees) != 3 || report.Totals.Orders != 4 || report.Totals.Revenue != 370.75 {
		t.Fatal(report)
	}
	a, b, c := report.Employees[0], report.Employees[1], report.Employees[2]
	if a.Name != "Ахмед" || b.Name != a.Name || a.ID != 8 || a.Deleted || a.Orders != 1 || a.Transfer != 200.5 ||
		b.ID != 7 || !b.Deleted || b.Orders != 2 || b.Revenue != 160.25 || b.Cash != 100.05 || b.Debt != 60.2 ||
		c.ID != 0 || c.Name != "Без продавца" || c.Deleted {
		t.Fatal(report)
	}
	var page struct {
		Sales   []Sale
		HasMore bool
	}
	stockRequest(t, r, "GET", path+"&employeeId=7", "", 200, &page)
	if page.HasMore || len(page.Sales) != 2 || page.Sales[0].ID != 3 || page.Sales[0].EmployeeName != "Старое имя" ||
		page.Sales[1].ID != 1 || len(page.Sales[1].Items) != 2 {
		t.Fatal(page)
	}
	stockRequest(t, r, "GET", path+"&employeeId=0", "", 200, &page)
	if len(page.Sales) != 1 || page.Sales[0].EmployeeName != "Владелец" {
		t.Fatal(page)
	}
	stockRequest(t, r, "GET", path+"&employeeId=7&before=-1", "", 400, nil)
	stockRequest(t, r, "GET", path+"&employeeId=bad", "", 400, nil)
}

func TestCashierHistoryPagination(t *testing.T) {
	r := cashierSaleRouter(t)
	wsExec(t, db, `UPDATE users SET role='branch_admin' WHERE id=11`)
	for i := 1; i <= 21; i++ {
		wsExec(t, db, `INSERT INTO sales(id,account_id,employee_id,payment_type,total,created_at)
			VALUES (?,101,7,'cash',10,'2026-03-10T12:00:00')`, i)
	}
	var page struct {
		Sales   []Sale
		HasMore bool
	}
	stockRequest(t, r, "GET", "/report?employeeId=7", "", 200, &page)
	if !page.HasMore || len(page.Sales) != 20 || page.Sales[0].ID != 21 || page.Sales[19].ID != 2 {
		t.Fatal(page)
	}
	stockRequest(t, r, "GET", "/report?employeeId=7&before=2", "", 200, &page)
	if page.HasMore || len(page.Sales) != 1 || page.Sales[0].ID != 1 {
		t.Fatal(page)
	}
}
