package main

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

// Стартовые деньги в кассе и в настройках — одни и те же 500 ₽.
// Приходы от продаж и погашение долга считаются по разным правилам.
// Проверяем полный путь от чеков до итоговой позиции на одной тестовой точке.
func TestRegisterDayReconcilesSalesCashAndFinance(t *testing.T) {
	r := setupReceiptTest(t)
	r.PUT("/finance/opening", setOpeningBalances)
	r.POST("/cash/shift/open", openCashShift)
	r.GET("/cash/shift/current", getCurrentCashShift)
	r.POST("/cash/shift/close", closeCashShift)
	r.POST("/sales", createSale)
	r.GET("/debt-customers", getDebtCustomers)
	r.POST("/debt-payments", createDebtPayment)
	r.POST("/global-expenses", createGlobalExpense)
	r.GET("/sales/stats", getSalesStats)
	r.GET("/finance/report", getFinanceReport)

	const owner, cashier = 7, 8
	call := func(user int, method, path, body string, dest any) {
		t.Helper()
		w := receiptTestRequest(r, method, path, body, user, receiptTestA)
		if w.Code != 200 {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
		}
		if dest != nil {
			if err := json.Unmarshal(w.Body.Bytes(), dest); err != nil {
				t.Fatalf("%s: %v: %s", path, err, w.Body)
			}
		}
	}

	// Только начальное состояние задаём напрямую. Товары и партии связаны
	// рецептами, чтобы в себестоимость попало фактическое списание со склада.
	wsExec(t, db, `INSERT INTO cards(id,account_id,name) VALUES (9,?,'Переводы')`, receiptTestA)
	wsExec(t, db, `INSERT INTO menu_products(id,account_id,name,type,price) VALUES
		(1,?1,'Чай','drink',100.05), (2,?1,'Пирог','food',80)`, receiptTestA)
	wsExec(t, db, `INSERT INTO warehouse_items(id,account_id,name,unit,quantity,price,unit_cost) VALUES
		(11,?1,'Чай в пакетиках','pcs',10,152.50,15.25), (12,?1,'Пирог порционный','pcs',10,350.50,35.05)`, receiptTestA)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,purchase_price,unit_cost,created_at)
		SELECT account_id,id,quantity,quantity,price,unit_cost,'2020-01-01T10:00:00Z' FROM warehouse_items WHERE account_id=?`, receiptTestA)
	wsExec(t, db, `INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,quantity)
		VALUES (?1,1,11,1), (?1,2,12,1)`, receiptTestA)

	from := time.Now().Format(time.DateOnly)
	call(owner, "PUT", "/finance/opening", fmt.Sprintf(`{"asOfDate":"%s","cash":500}`, from), nil)
	call(owner, "PUT", "/settings/receipts", `{"enabled":true,"mode":"print"}`, nil)
	var shift struct{ Shift cashShiftView }
	call(cashier, "POST", "/cash/shift/open", `{"openingCash":500}`, &shift)
	if shift.Shift.ID == 0 || shift.Shift.Expected != 500 {
		t.Fatalf("opening float: %+v", shift)
	}

	var paid struct {
		Sale
		Receipt *purchaseReceipt
	}
	const cashOrder = `{"clientRef":"cash-1","paymentType":"cash","cashGiven":200,"discountPercent":10,
		"items":[{"productId":1,"qty":1,"price":100.05},{"productId":2,"qty":1,"price":80}]}`
	call(cashier, "POST", "/sales", cashOrder, &paid)
	// 10% от 180,05 ₽ = 18,005 ₽. Округление скидки один раз на чек.
	if paid.Subtotal != 180.05 || paid.DiscountAmount != 18.01 || paid.Total != 162.04 || paid.ChangeAmount != 37.96 ||
		paid.Receipt == nil || paid.Receipt.Total != paid.Total || paid.Receipt.CashGiven != 200 || paid.Receipt.DiscountAmount != paid.DiscountAmount {
		t.Fatalf("cash order and receipt do not reconcile: %+v / %+v", paid.Sale, paid.Receipt)
	}
	// Повтор после обрыва связи не должен менять ни выручку, ни остатки.
	var retry Sale
	call(cashier, "POST", "/sales", cashOrder, &retry)
	if retry.ID != paid.ID || retry.Total != paid.Total {
		t.Fatalf("cash retry: %+v", retry)
	}

	call(cashier, "POST", "/sales", `{"paymentType":"transfer","cardId":9,
		"items":[{"productId":1,"qty":2,"price":100.05}]}`, nil)
	call(cashier, "POST", "/sales", `{"paymentType":"debt","customerName":"Ирина",
		"items":[{"productId":2,"qty":1,"price":80}]}`, nil)
	var clients []DebtCustomer
	call(cashier, "GET", "/debt-customers", "", &clients)
	if len(clients) != 1 || clients[0].DebtTotal != 80 {
		t.Fatalf("new debt: %+v", clients)
	}
	call(cashier, "POST", "/debt-payments", fmt.Sprintf(
		`{"customerId":%d,"amount":20.25,"method":"cash","expectedRemaining":80}`, clients[0].ID), nil)
	call(cashier, "GET", "/debt-customers", "", &clients)
	if len(clients) != 1 || clients[0].DebtTotal != 59.75 {
		t.Fatalf("remaining debt: %+v", clients)
	}
	call(owner, "POST", "/global-expenses", `{"name":"Салфетки","paymentSource":"cash","amount":12.34}`, nil)

	// 500 + 162,04 + 20,25 − 12,34. Переводы и неоплаченные покупки наличных не добавляют.
	call(cashier, "GET", "/cash/shift/current", "", &shift)
	if shift.Shift.Expected != 669.95 || shift.Shift.CashSales != 162.04 || shift.Shift.DebtCash != 20.25 || shift.Shift.CashExpenses != 12.34 {
		t.Fatalf("live shift: %+v", shift)
	}
	var closed cashShiftView
	call(cashier, "POST", "/cash/shift/close", fmt.Sprintf(
		`{"shiftId":%d,"countedCash":669.95,"expectedCash":669.95}`, shift.Shift.ID), &closed)
	if closed.Expected != 669.95 || closed.Counted != 669.95 || closed.Difference != 0 {
		t.Fatalf("closing cash: %+v", closed)
	}

	period := "?from=" + from + "&to=" + time.Now().Format(time.DateOnly)
	var stats struct {
		SalesCount                                                                               int
		TotalRevenue, TotalDiscount, CashTotal, TransferTotal, DebtTotal, TotalCost, GrossProfit float64
	}
	call(owner, "GET", "/sales/stats"+period, "", &stats)
	// Выручка 162,04 + 200,10 + 80. Себестоимость 3 × 15,25 + 2 × 35,05.
	if stats.SalesCount != 3 || stats.TotalRevenue != 442.14 || stats.TotalDiscount != 18.01 ||
		stats.CashTotal != 162.04 || stats.TransferTotal != 200.10 || stats.DebtTotal != 80 ||
		stats.TotalCost != 115.85 || stats.GrossProfit != 326.29 {
		t.Fatalf("sales stats: %+v", stats)
	}
	var report struct {
		PnL, Cash, Position map[string]float64
	}
	call(owner, "GET", "/finance/report"+period, "", &report)
	check := func(section string, got, want map[string]float64) {
		t.Helper()
		for key, value := range want {
			if actual, ok := got[key]; !ok || actual != value {
				t.Errorf("%s.%s: got %v, want %v", section, key, actual, value)
			}
		}
	}
	check("pnl", report.PnL, map[string]float64{
		"revenue": stats.TotalRevenue, "revenueCash": stats.CashTotal, "revenueCard": stats.TransferTotal, "revenueDebt": stats.DebtTotal,
		"cogs": stats.TotalCost, "grossProfit": stats.GrossProfit, "expenses": 12.34, "netProfit": 313.95,
	})
	check("cash", report.Cash, map[string]float64{"inSales": 162.04, "inDebt": 20.25, "outExpenses": 12.34, "net": 169.95})
	// Начальная позиция 500 + 503. В конце дня прибавилось ровно 313,95 ₽ чистой прибыли.
	check("position", report.Position, map[string]float64{
		"cashNow": closed.Counted, "bank": 200.10, "receivables": clients[0].DebtTotal, "inventory": 387.15, "netPosition": 1316.95,
	})
}
