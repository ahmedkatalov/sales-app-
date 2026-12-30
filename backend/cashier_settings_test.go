package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func cashierSettingsAPI(t *testing.T) func(int, int, string, string, string, int) string {
	t.Helper()
	r := setupReceiptTest(t)
	seedCheckoutShift(t, receiptTestA)
	seedCheckoutShift(t, receiptTestB)
	wsExec(t, db, `INSERT INTO users (id,account_id,owner_account_id,workspace_id,data_account_id,username,password,role)
		VALUES (9,41,41,9,4100009,'second','','worker'),(10,41,41,9,4100009,'manager','','branch_admin'),
		       (11,41,41,10,4100010,'other-point','','worker')`)
	r.GET("/employees", getEmployees)
	r.GET("/my-workspaces", getMyWorkspaces)
	r.GET("/workspace-users", getWorkspaceUsers)
	r.GET("/workspace-access", getWorkspaceAccess)
	r.POST("/workspace-users", createWorkspaceUser)
	r.DELETE("/workspace-users/:id", deleteWorkspaceUser)
	r.POST("/employees", createEmployee)
	r.PUT("/employees/:id/assignment", assignCashier)
	r.POST("/employees/:id/verify", verifyEmployeePassword)
	r.PUT("/employees/:id/password", setEmployeePassword)
	r.DELETE("/employees/:id", deleteEmployee)
	r.GET("/settings/cashier", getCashierSettings)
	r.PUT("/settings/cashier", setCashierSettings)
	r.GET("/settings/business-day", getBusinessDaySettings)
	r.PUT("/settings/business-day", setBusinessDaySettings)
	r.POST("/sales", createSale)
	return func(user, point int, method, path, body string, status int) string {
		t.Helper()
		w := receiptTestRequest(r, method, path, body, user, point)
		if w.Code != status {
			t.Fatalf("%s %s user %d point %d: got %d, want %d: %s", method, path, user, point, w.Code, status, w.Body)
		}
		return w.Body.String()
	}
}

func TestCashierLoginAssignment(t *testing.T) {
	call := cashierSettingsAPI(t)
	const a, b = receiptTestA, receiptTestB
	// Existing staff remain shared after upgrading the point.
	wsExec(t, db, `DROP INDEX idx_employee_login`)
	wsExec(t, db, `ALTER TABLE employees DROP COLUMN user_id`)
	wsExec(t, db, `INSERT INTO employees(account_id,name) VALUES(?,'Общая')`, a)
	createTables()
	var register Employee
	res := call(10, a, "POST", "/employees", `{"name":" Ахмед ","userId":8}`, 200)
	if json.Unmarshal([]byte(res), &register) != nil || register.ID <= 0 || register.Name != "Ахмед" || register.UserID != 8 || register.AccountID != a {
		t.Fatal(res)
	}
	check := func(login int, path string, assigned int) {
		t.Helper()
		body := call(login, a, "GET", path, "", 200)
		var rows []Employee
		if json.Unmarshal([]byte(body), &rows) != nil || len(rows) != 1+assigned || !strings.Contains(body, "Общая") || strings.Contains(body, "Ахмед") != (assigned == 1) {
			t.Fatal(body)
		}
	}
	check(8, "/employees", 1)
	check(9, "/employees?userId=8", 0)
	check(7, "/employees?userId=9", 0)
	check(10, "/employees", 1)
	call(10, b, "GET", "/employees", "", 403)
	call(10, a, "POST", "/employees", `{"name":"Нет","userId":11}`, 400)
	call(8, a, "POST", "/employees", `{"name":"Нет"}`, 403)
	call(7, a, "POST", "/employees", `{"name":"Ахмед"}`, 409)
	path := fmt.Sprintf("/employees/%d", register.ID)
	call(8, a, "DELETE", path, "", 403)
	call(8, a, "PUT", path+"/password", `{}`, 403)
	call(7, b, "DELETE", path, "", 404)
	call(7, b, "PUT", path+"/password", `{}`, 404)
	call(9, a, "POST", path+"/verify", `{}`, 404)
	call(8, a, "PUT", path+"/assignment", `{"userId":9}`, 403)
	call(7, b, "PUT", path+"/assignment", `{"userId":0}`, 404)
	call(7, a, "PUT", path+"/assignment", `{"userId":11}`, 400)
	call(7, a, "PUT", path+"/assignment", `{"userId":9}`, 200)
	check(8, "/employees", 0)
	check(9, "/employees", 1)
	const sale = `{"paymentType":"cash","items":[{"name":"Чай","qty":1,"price":100}],"employeeId":%d}`
	for _, id := range []int{0, register.ID} {
		if body := call(8, a, "POST", "/sales", fmt.Sprintf(sale, id), 409); !strings.Contains(body, "cashier_required") {
			t.Fatal(body)
		}
	}
	call(10, a, "PUT", path+"/assignment", `{"userId":0}`, 200)
	check(8, "/employees", 1)
	call(8, a, "POST", "/sales", fmt.Sprintf(sale, register.ID), 200)
}

func TestCashierAssignmentConflict(t *testing.T) {
	call := cashierSettingsAPI(t)
	const point = receiptTestA
	call(7, point, "POST", "/employees", `{"name":"Магомед","userId":8}`, 200)
	call(7, point, "POST", "/employees", `{"name":"Магомед","userId":9}`, 200)
	id := wsCount(t, db, "SELECT id FROM employees WHERE user_id=8")
	path := fmt.Sprintf("/employees/%d/assignment", id)
	call(7, point, "PUT", path, `{"userId":9}`, 409)
	call(7, point, "PUT", path, `{"userId":0}`, 409)
	if wsCount(t, db, "SELECT user_id FROM employees WHERE id=?", id) != 8 {
		t.Fatal("assignment conflict changed a register")
	}
}

func TestCashierSeveralPoints(t *testing.T) {
	call := cashierSettingsAPI(t)
	const a, b = receiptTestA, receiptTestB
	wsExec(t, db, "UPDATE users SET data_account_id=0 WHERE id=8")
	var logins []User
	body := call(7, a, "GET", "/workspace-users", "", 200)
	if json.Unmarshal([]byte(body), &logins) != nil {
		t.Fatal(body)
	}
	found := false
	for _, u := range logins {
		if u.ID == 8 && u.DataAccountID == a {
			found = true
		}
	}
	if !found {
		t.Fatal("legacy login missing primary point")
	}
	wsExec(t, db, `INSERT INTO user_workspaces(user_id, owner_account_id, workspace_id, data_account_id, role)
		VALUES (8,41,10,4100010,'worker')`)
	for _, point := range []int{a, b} {
		var points []Workspace
		body := call(8, point, "GET", "/my-workspaces", "", 200)
		if json.Unmarshal([]byte(body), &points) != nil || len(points) != 2 || points[0].DataAccountID != a || points[1].DataAccountID != b {
			t.Fatal(body)
		}
	}
	call(7, b, "POST", "/employees", `{"name":"Магомед","userId":8}`, 200)
	if call(8, a, "GET", "/employees", "", 200) != "[]" || !strings.Contains(call(8, b, "GET", "/employees", "", 200), "Магомед") {
		t.Fatal("cashier was not scoped to the additional point")
	}
	id := wsCount(t, db, "SELECT id FROM employees WHERE account_id=?", b)
	body = fmt.Sprintf(`{"employeeId":%d,"paymentType":"cash","items":[{"name":"Чай","qty":1,"price":90}]}`, id)
	call(8, b, "POST", "/sales", body, 200)
	wsExec(t, db, "DELETE FROM user_workspaces WHERE user_id=8")
	call(8, b, "GET", "/employees", "", 403)
	call(8, b, "POST", "/sales", strings.Replace(body, fmt.Sprintf(`"employeeId":%d`, id), `"employeeId":0`, 1), 409)
	if wsCount(t, db, "SELECT COUNT(*) FROM sales WHERE account_id=?", b) != 1 || wsCount(t, db, "SELECT COUNT(*) FROM sales WHERE account_id=?", a) != 0 {
		t.Fatal("sale moved across points")
	}
}

func TestCashierManagerWithoutProfile(t *testing.T) {
	call := cashierSettingsAPI(t)
	for id, expected := range map[int]string{7: "Владелец", 10: "Администратор"} {
		body := call(id, receiptTestA, "POST", "/sales", `{"employeeName":"Подставное имя","paymentType":"cash","items":[{"name":"Чай","qty":1,"price":90}]}`, 200)
		var sale Sale
		if json.Unmarshal([]byte(body), &sale) != nil || sale.EmployeeName != expected || sale.EmployeeID != 0 {
			t.Fatal(body)
		}
	}
}

func TestCashierNewLogin(t *testing.T) {
	call := cashierSettingsAPI(t)
	const point = receiptTestA
	const login = `{"username":"shop","workspaceId":9,"password":"test-password","role":"worker"}`
	call(8, point, "GET", "/workspace-users", "", 403)
	call(8, point, "GET", "/workspace-access", "", 403)
	call(8, point, "POST", "/workspace-users", login, 403)
	call(10, point, "POST", "/workspace-users", strings.Replace(login, `"workspaceId":9`, `"workspaceId":10`, 1), 403)
	call(10, point, "DELETE", "/workspace-users/11", "", 404)
	call(7, point, "POST", "/workspace-users", strings.Replace(login, "test-password", strings.Repeat("x", 80), 1), 400)
	body := call(10, point, "POST", "/workspace-users", login, 200)
	var user User
	if json.Unmarshal([]byte(body), &user) != nil || user.DataAccountID != point || user.Role != "worker" {
		t.Fatal(body)
	}
	call(10, point, "POST", "/employees", fmt.Sprintf(`{"name":"Ахмед","userId":%d}`, user.ID), 200)
	call(10, point, "POST", "/employees", fmt.Sprintf(`{"name":"Магомед","userId":%d}`, user.ID), 200)
	var employees []Employee
	body = call(user.ID, point, "GET", "/employees", "", 200)
	if json.Unmarshal([]byte(body), &employees) != nil || len(employees) != 2 || employees[0].UserID != user.ID || employees[1].UserID != user.ID {
		t.Fatal(body)
	}
	if strings.Contains(call(10, point, "GET", "/workspace-users", "", 200), "other-point") {
		t.Fatal("administrator was given accounts from another point")
	}
	call(10, point, "DELETE", fmt.Sprintf("/workspace-users/%d", user.ID), "", 200)
	if call(8, point, "GET", "/employees", "", 200) != "[]" {
		t.Fatal("deleting a login must not share its registers")
	}
}

func TestCashierResetIndependentOfBusinessDay(t *testing.T) {
	call := cashierSettingsAPI(t)
	const a, b, path = receiptTestA, receiptTestB, "/settings/cashier"
	check := func(user, point int, expected string) {
		t.Helper()
		body := call(user, point, "GET", path, "", 200)
		if !strings.Contains(body, `"resetTime":"`+expected+`"`) {
			t.Fatal(body)
		}
	}
	check(8, a, "07:00")
	call(7, a, "PUT", "/settings/business-day", `{"dayStartHour":9}`, 200)
	call(10, a, "PUT", path, `{"resetTime":"06:35"}`, 200)
	call(8, a, "PUT", path, `{"resetTime":"01:00"}`, 403)
	call(10, b, "PUT", path, `{"resetTime":"02:00"}`, 403)
	call(8, b, "GET", path, "", 403)
	for _, v := range []string{"", "6:35", "24:00", "07:60", "07:00:00"} {
		call(7, a, "PUT", path, `{"resetTime":"`+v+`"}`, 400)
	}
	createTables()
	check(8, a, "06:35")
	check(7, b, "07:00")
	if d, err := readBusinessDay(db, a); err != nil || d.startMinutes() != 9*60 {
		t.Fatal("cashier settings changed the reporting period")
	}
}
