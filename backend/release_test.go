package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// Все рабочие маршруты и middleware, отдельный файл SQLite с теми же
// настройками, что на сервере. Тест не требует внешней почты или принтера.
func TestNewCompanyCheckoutAcrossRestart(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("SUPER_ADMIN_TOKEN", "test-only")
	t.Setenv("ALLOWED_ORIGINS", "")
	path := filepath.Join(t.TempDir(), "register.db")
	original := db
	defer func() { db = original }()
	open := func() *gin.Engine {
		conn, err := sql.Open("sqlite3", "file:"+path+"?_busy_timeout=10000&_journal_mode=WAL&_foreign_keys=on")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		conn.SetMaxOpenConns(1)
		db = conn
		createTables()
		return buildRouter()
	}
	router := open()
	var token string
	call := func(method, path, body string, status int, dest any) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if path == "/super/accounts" {
			req.Header.Set("X-Super-Token", "test-only")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		if res.Code != status {
			t.Fatalf("%s %s: got %d want %d", method, path, res.Code, status)
		}
		if dest != nil {
			if err := json.Unmarshal(res.Body.Bytes(), dest); err != nil {
				t.Fatal(err)
			}
		}
	}
	call("GET", "/sales", "", 401, nil)
	var company struct{ UserID int }
	call("POST", "/super/accounts", `{"companyName":"Тест","username":"fixture","password":"fixture-password"}`, 200, &company)
	var session struct {
		Token         string
		DataAccountID int
	}
	call("POST", "/auth/login", `{"username":"fixture","password":"fixture-password"}`, 200, &session)
	if session.Token == "" || session.DataAccountID == 0 {
		t.Fatal("login did not select a workspace")
	}
	token = session.Token
	call("POST", "/cash/shift/open", `{"openingCash":100}`, 200, nil)
	var order PendingSale
	call("POST", "/pending-sales", `{"clientRef":"hold","discountPercent":10,"items":[{"name":"Чай","price":100.05,"qty":1}]}`, 200, &order)
	pathOrder := fmt.Sprintf("/pending-sales/%d", order.ID)
	const addition = `{"clientRef":"append","items":[{"name":"Пирог","price":80,"qty":1}]}`
	call("POST", pathOrder+"/items", addition, 200, &order)
	if order.Total != 162.04 || order.Revision != 1 {
		t.Fatalf("wrong pending order: %+v", order)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	router = open()
	call("POST", pathOrder+"/items", addition, 200, &order)
	if len(order.Items) != 2 || order.Total != 162.04 || order.Revision != 1 {
		t.Fatal("duplicate after restart")
	}
	call("POST", pathOrder+"/confirm", `{"paymentType":"cash","revision":0}`, 409, nil)
	var sale Sale
	const confirm = `{"paymentType":"cash","revision":1,"cashGiven":200}`
	call("POST", pathOrder+"/confirm", confirm, 200, &sale)
	if sale.Total != 162.04 || sale.ChangeAmount != 37.96 || sale.AccountID != session.DataAccountID {
		t.Fatalf("wrong payment: %+v", sale)
	}
	call("POST", pathOrder+"/confirm", confirm, 409, nil)
	var shift struct{ Shift cashShiftView }
	call("GET", "/cash/shift/current", "", 200, &shift)
	if shift.Shift.Expected != 262.04 {
		t.Fatalf("wrong cash: %+v", shift)
	}
	call("POST", "/auth/logout", "{}", 200, nil)
	call("GET", "/sales", "", 401, nil)

	// При отказе записи в БД логин не должен возвращать фиктивную сессию
	// или безвозвратно расходовать код подтверждения.
	token = ""
	wsExec(t, db, `INSERT INTO login_otp_codes(user_id,code,email,expires_at,created_at) VALUES(?,'123456','fixture@example.test',?,?)`, company.UserID, time.Now().Add(time.Hour).Format(time.RFC3339), time.Now().Format(time.RFC3339))
	wsExec(t, db, `CREATE TRIGGER reject_login BEFORE INSERT ON user_sessions BEGIN SELECT RAISE(ABORT,'test'); END`)
	const otp = `{"username":"fixture","code":"123456"}`
	call("POST", "/auth/login-otp/confirm", otp, 500, nil)
	wsExec(t, db, `DROP TRIGGER reject_login`)
	call("POST", "/auth/login-otp/confirm", otp, 200, &session)
	call("POST", "/auth/login-otp/confirm", otp, 401, nil)
	token = session.Token
	call("GET", "/sales", "", 200, nil)
	var result string
	if err := db.QueryRow("PRAGMA integrity_check").Scan(&result); err != nil || result != "ok" {
		t.Fatalf("integrity: %v %s", err, result)
	}
}
