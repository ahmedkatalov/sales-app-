package main

import (
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func financeFixture(t *testing.T) func(string, string, string, int) map[string]any {
	t.Helper()
	previous := db
	testDB, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	testDB.SetMaxOpenConns(1)
	db = testDB
	t.Cleanup(func() { db = previous; testDB.Close() })
	createTables()
	wsExec(t, db, `INSERT INTO users (id, username, password, role, data_account_id)
		VALUES (7,'finance','','branch_admin',101)`)
	wsExec(t, db, `INSERT INTO account_settings(account_id, day_start_hour) VALUES (101,6)`)
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("authedUserID", 7) })
	r.GET("/report", getFinanceReport)
	r.PUT("/opening", setOpeningBalances)
	r.GET("/owner", getOwnerFinance)
	r.POST("/owner", createOwnerEntry)
	r.POST("/expenses", createGlobalExpense)
	r.GET("/employees", getEmployeeAnalytics)
	return func(method, url, body string, status int) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, url, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		r.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s %s: got %d want %d: %s", method, url, w.Code, status, w.Body)
		}
		var result map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
}

func TestFinanceReportReconcilesProfitCashBankAndOwner(t *testing.T) {
	request := financeFixture(t)
	request("PUT", "/opening", `{"asOfDate":"2025-02-28","cash":100,"bank":200,"owedToOwner":30,"supplierDebts":20,"customerDebts":33,"inventoryValue":99}`, 200)
	// Операции до начала учёта уже включены в начальный баланс.
	before := time.Date(2025, 2, 28, 5, 59, 0, 0, time.Local).Format(time.RFC3339)
	night := time.Date(2025, 3, 1, 2, 0, 0, 0, time.Local).Format(time.RFC3339)
	wsExec(t, db, `INSERT INTO sales(id,account_id,payment_type,total,created_at) VALUES
		(1,101,'cash',80,?1),(2,101,'transfer',120,?1),(3,101,'debt',60,?1),
		(4,101,'cash',1000,?2),(5,102,'transfer',1000,?1)`, night, before)
	wsExec(t, db, `INSERT INTO sale_items(sale_id,qty,cost) VALUES(1,2,5.25),(2,2,6),(3,1,7.50),(4,1,10),(5,1,1000)`)
	wsExec(t, db, `INSERT INTO owner_ledger(account_id,kind,amount,created_at) VALUES
		(101,'contribution',12,?1),(101,'reimbursement',5,?1),(101,'withdrawal',7,?1),
		(101,'contribution',1000,?2),(102,'contribution',1000,?1)`, night, before)
	wsExec(t, db, `INSERT INTO cash_movements(account_id,type,amount,created_at) VALUES
		(101,'in',21,?1),(101,'out',8,?1),(101,'in',1000,?2),(102,'out',1000,?1)`, night, before)
	wsExec(t, db, `INSERT INTO debt_customers(id,account_id,name) VALUES(1,101,'Гость'),(2,101,'Другой гость')`)
	wsExec(t, db, `INSERT INTO debts(account_id,customer_id,amount) VALUES(101,1,60)`)
	wsExec(t, db, `INSERT INTO debt_payments(account_id,customer_id,method,amount,created_at) VALUES
		(101,1,'cash',15,?1),(101,1,'transfer',10,?1),(101,2,'cash',5,?1)`, night)
	wsExec(t, db, `INSERT INTO warehouse_items(account_id,name,quantity,unit_cost) VALUES (101,'Сырьё',3,20)`)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,purchase_ref) VALUES
		(101,'abc'),(101,'abc'),(101,'def'),(101,'ghi'),(102,'foreign')`)
	wsExec(t, db, `INSERT INTO global_expenses(account_id,payment_source,amount,created_at,purchase_ref) VALUES
		(101,'cash',20,?1,''),(101,'card',11,?1,'foreign'),(101,'owner',6,?1,''),
		(101,'cash',50,?1,'abc'),(101,'card',15,?1,'def'),(101,'owner',8,?1,'ghi'),
		(101,'owner',1000,?2,''),(102,'owner',1000,?1,'')`, night, before)
	report := request("GET", "/report?from=2025-02-28&to=2025-02-28", "", 200)
	for section, fields := range map[string]map[string]float64{
		"pnl":       {"revenue": 260, "cogs": 30, "grossProfit": 230, "expenses": 37, "netProfit": 193},
		"purchases": {"cash": 50, "card": 15, "owner": 8, "total": 73},
		"cash":      {"inSales": 80, "inDebt": 20, "inOwner": 12, "inManual": 21, "outExpenses": 20, "outPurchases": 50, "outManual": 8, "net": 43},
		"position":  {"cashNow": 143, "bank": 304, "owedToOwner": 51, "receivables": 35, "inventory": 60, "payables": 20, "netPosition": 471},
	} {
		got := report[section].(map[string]any)
		for field, want := range fields {
			if got[field] != want {
				t.Errorf("%s.%s: got %v, want %v", section, field, got[field], want)
			}
		}
	}
	owner := request("GET", "/owner", "", 200)
	if owner["owed"] != 51.0 || owner["fromExpenses"] != 14.0 {
		t.Errorf("wrong owner balance: %v", owner)
	}
	// В следующем месяце операций нет. Накопительные остатки перенесены.
	next := request("GET", "/report?from=2025-03-01&to=2025-03-01", "", 200)
	if next["position"].(map[string]any)["bank"] != 304.0 || next["cash"].(map[string]any)["net"] != 0.0 {
		t.Errorf("wrong carry-forward: %v", next)
	}
}

func TestFinanceInputAndMissingData(t *testing.T) {
	request := financeFixture(t)
	request("GET", "/report?from=2025-02-29", "", 400)
	request("GET", "/report?from=2025-03-02&to=2025-03-01", "", 400)
	request("PUT", "/opening", `{"asOfDate":"2025-02-30"}`, 400)
	request("PUT", "/opening", `{"asOfDate":"2025-02-28","cash":250,"customerDebts":80,"inventoryValue":100}`, 200)
	early := request("GET", "/report?to=2025-02-27", "", 200)["position"].(map[string]any)
	if early["cashNow"] != 0.0 {
		t.Errorf("future opening balance included: %v", early)
	}
	first := request("GET", "/report?to=2025-02-28", "", 200)["position"].(map[string]any)
	if first["receivables"] != 80.0 || first["inventory"] != 100.0 {
		t.Errorf("missing opening estimates: %v", first)
	}
	wsExec(t, db, `INSERT INTO debt_customers(account_id,name) VALUES(101,'Гость')`)
	wsExec(t, db, `INSERT INTO warehouse_items(account_id,name,quantity) VALUES(101,'Молоко',0)`)
	zero := request("GET", "/report", "", 200)["position"].(map[string]any)
	if zero["receivables"] != 0.0 || zero["inventory"] != 0.0 {
		t.Errorf("opening estimates counted twice: %v", zero)
	}
	request("POST", "/expenses", `{"amount":0.001}`, 400)
	request("POST", "/owner", `{"amount":1,"kind":"contribution","date":"bad"}`, 400)
	created := request("POST", "/expenses", `{"accountId":102,"amount":1.005,"paymentSource":"card"}`, 200)
	if created["amount"] != 1.01 || created["accountId"] != 101.0 {
		t.Errorf("invalid expense: %v", created)
	}
	wsExec(t, db, `DROP TABLE cash_movements`)
	request("GET", "/report", "", 500)
}

func TestEmployeeReportIncludesAnonymousSalesOnce(t *testing.T) {
	request := financeFixture(t)
	night := time.Date(2025, 3, 1, 2, 0, 0, 0, time.Local).Format(time.RFC3339)
	wsExec(t, db, `INSERT INTO employees(id,account_id,name) VALUES(5,101,'Анна')`)
	wsExec(t, db, `INSERT INTO sales(id,account_id,employee_id,payment_type,total,created_at) VALUES
		(1,101,5,'cash',10.10,?1),(2,101,NULL,'transfer',15.21,?1),(3,101,0,'debt',50.19,?1),
		(4,102,5,'cash',1000,?1)`, night)
	wsExec(t, db, `INSERT INTO sale_items(sale_id,qty) VALUES(1,2),(1,3),(2,1),(4,30)`)
	report := request("GET", "/employees?from=2025-02-28&to=2025-02-28", "", 200)
	got := report["totals"].(map[string]any)
	if got["revenue"] != 75.5 || got["itemsSold"] != 6.0 || got["orders"] != 3.0 {
		t.Errorf("wrong totals: %v", got)
	}
	employees := report["employees"].([]any)
	if len(employees) != 2 || employees[0].(map[string]any)["revenue"] != 65.4 || employees[1].(map[string]any)["itemsSold"] != 5.0 {
		t.Errorf("wrong roster: %v", employees)
	}
	hour := report["byHour"].([]any)[2].(map[string]any)
	friday := report["byWeekday"].([]any)[5].(map[string]any)
	if hour["revenue"] != 75.5 || friday["revenue"] != 75.5 {
		t.Errorf("wrong working day: %v %v", hour, friday)
	}
	wsExec(t, db, `DROP TABLE sale_items`)
	request("GET", "/employees", "", 500)
}

func TestOwnerRepaymentUsesCurrentBalanceWithoutRestrictingWithdrawals(t *testing.T) {
	request := financeFixture(t)
	request("POST", "/owner", `{"kind":"contribution","amount":42.05}`, 200)
	request("POST", "/owner", `{"kind":"reimbursement","amount":42.05}`, 200)
	request("POST", "/owner", `{"kind":"reimbursement","amount":42.05}`, 409)
	owner := request("POST", "/owner", `{"kind":"withdrawal","amount":30}`, 200)
	if owner["owed"] != 0.0 || owner["withdrawals"] != 30.0 || owner["reimbursements"] != 42.05 {
		t.Errorf("incorrect owner balance after repayment: %v", owner)
	}
}
