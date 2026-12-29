package main

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
)

const (
	stationPath = "/receipts/station"
	stationA    = `"stationId":"station-device-id-1"`
	stationB    = `"stationId":"station-device-id-2"`
	pollA       = `{` + stationA + `,"ready":true}`
	pollB       = `{` + stationB + `,"ready":true}`
	stopA       = `{` + stationA + `,"ready":false}`
	autoSale    = `{"saleId":100,"requestId":"auto-100"}`
	copySale    = `{"saleId":100,"requestId":"manual-request-1234"}`
	testPrint   = `{"test":true,"saleId":0,"requestId":"manual-request-6789"}`
)

type stationFixture struct {
	*testing.T
	*gin.Engine
}

func setupStation(t *testing.T) stationFixture {
	t.Helper()
	r := setupReceiptTest(t)
	registerReceiptStation(r.Group("/"))
	wsExec(t, db, `INSERT INTO receipt_settings(account_id,enabled,mode,endpoint,token,shop_name) VALUES
		(?,1,'webhook','https://example.test/receipt','gateway-secret','Кофейня'),(?,1,'print','','','Вторая точка')`, receiptTestA, receiptTestB)
	wsExec(t, db, `INSERT INTO sales(id,account_id,payment_type,employee_name,total) VALUES
		(100,?,'cash','Кассир',350),(101,?,'transfer','Кассир',120),(102,?,'debt','Кассир',100),(103,?,'cash','Другая точка',200)`,
		receiptTestA, receiptTestA, receiptTestA, receiptTestB)
	wsExec(t, db, `INSERT INTO sale_items(sale_id,name,qty,price,total) VALUES (100,'Кофе',1,350,350)`)
	return stationFixture{t, r}
}

func (f stationFixture) request(path, body string, code int) string {
	f.Helper()
	method := "POST"
	if body == "" {
		method = "GET"
	}
	w := receiptTestRequest(f.Engine, method, stationPath+path, body, 8, receiptTestA)
	if w.Code != code || w.Header().Get("Cache-Control") != "no-store" {
		f.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
	}
	output := w.Body.String()
	if strings.Contains(output, "station-device-id") || strings.Contains(output, "gateway-secret") || strings.Contains(output, "example.test") {
		f.Fatalf("station response included connection details: %s", output)
	}
	return output
}

func (f stationFixture) expect(path, body, want string) {
	f.Helper()
	if got := f.request(path, body, 200); got != want {
		f.Fatalf("station %s: got %s, want %s", path, got, want)
	}
}

func TestReceiptStationPaidOnce(t *testing.T) {
	f := setupStation(t)
	wsExec(t, db, `UPDATE receipt_settings SET shop_font='mono', shop_size='large', show_brand=0 WHERE account_id=?`, receiptTestA)
	f.expect("", "", `{"online":false}`)
	f.request("/jobs", autoSale, 409)
	f.expect("/poll", pollA, `{"job":null,"online":true}`)
	f.expect("", "", `{"online":true}`)
	f.request("/poll", pollB, 409)
	f.request("/poll", `{`+stationB+`,"ready":false}`, 409)
	f.expect("/jobs", autoSale, `{"id":1,"status":"queued"}`)
	f.request("/jobs", copySale, 409)
	f.request("/jobs/1/finish", `{`+stationA+`,"status":"sent"}`, 409)
	response := f.request("/poll", pollA, 200)
	var got struct {
		Job struct {
			ID      int
			Test    bool
			SaleID  int
			Receipt purchaseReceipt
		}
	}
	if err := json.Unmarshal([]byte(response), &got); err != nil || got.Job.ID != 1 || got.Job.Test || got.Job.SaleID != 100 ||
		got.Job.Receipt.Total != 350 || got.Job.Receipt.EmployeeName != "Кассир" || len(got.Job.Receipt.Items) != 1 ||
		got.Job.Receipt.ShopFont != "mono" || got.Job.Receipt.ShopSize != "large" || got.Job.Receipt.ShowBrand ||
		got.Job.Receipt.Items[0].Name != "Кофе" || got.Job.Receipt.ShopName != "Кофейня" {
		t.Fatalf("wrong receipt: %s", response)
	}
	f.expect("/jobs", autoSale, `{"id":1,"status":"claimed"}`)
	f.expect("/poll", pollA, `{"job":null,"online":true}`)
	f.request("/jobs/1/finish", `{`+stationB+`,"status":"sent"}`, 409)
	f.request("/jobs/1/finish", `{`+stationA+`,"status":"queued"}`, 400)
	f.expect("/jobs/1/finish", `{`+stationA+`,"status":"sent"}`, `{"id":1,"status":"sent"}`)
	f.expect("/jobs/1/finish", `{`+stationA+`,"status":"sent"}`, `{"id":1,"status":"sent"}`)
	f.request("/jobs/1/finish", `{`+stationA+`,"status":"failed"}`, 409)
	f.expect("/jobs/1", "", `{"id":1,"status":"sent"}`)
	f.request("/jobs", copySale, 409)
	wsExec(t, db, `UPDATE receipt_print_jobs SET updated_at=updated_at-4`)
	f.expect("/jobs", copySale, `{"id":2,"status":"queued"}`)
	f.expect("/poll", stopA, `{"job":null,"online":false}`)
	f.expect("/jobs", autoSale, `{"id":1,"status":"sent"}`)
	f.expect("/jobs/2", "", `{"id":2,"status":"expired"}`)
	if wsCount(t, db, `SELECT COUNT(*) FROM sales`) != 4 || wsCount(t, db, `SELECT COUNT(*) FROM receipt_deliveries`) != 0 {
		t.Fatal("printing changed sales or gateway state")
	}
}

func TestReceiptStationPrinterNamePerPoint(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", `{`+stationA+`,"ready":true,"printerName":"  Бар · P83  "}`, 200)
	f.expect("", "", `{"online":true,"printerName":"Бар · P83"}`)
	// A second station cannot change the label in the first point.
	f.request("/poll", `{`+stationB+`,"ready":true,"printerName":"Кухня"}`, 409)
	f.request("/poll", `{`+stationA+`,"ready":true,"heartbeatOnly":true,"printerName":"Кухня"}`, 200)
	f.request("/poll", pollA, 200)
	f.expect("", "", `{"online":true,"printerName":"Бар · P83"}`)
	other := receiptTestRequest(f.Engine, "POST", stationPath+"/poll",
		`{`+stationA+`,"ready":true,"printerName":"Кухня · P83"}`, 7, receiptTestB)
	if other.Code != 200 {
		t.Fatal(other.Body)
	}
	f.request("/poll", `{`+stationA+`,"ready":true,"printerName":"Зал · P83"}`, 200)
	f.expect("", "", `{"online":true,"printerName":"Зал · P83"}`)
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-13 WHERE account_id=?`, receiptTestA)
	f.expect("", "", `{"online":false}`)
	f.request("/poll", pollB, 200)
	f.expect("", "", `{"online":true}`)
	other = receiptTestRequest(f.Engine, "GET", stationPath, "", 7, receiptTestB)
	if other.Code != 200 || other.Body.String() != `{"online":true,"printerName":"Кухня · P83"}` {
		t.Fatalf("wrong station in second point: %d %s", other.Code, other.Body)
	}
}

func TestReceiptStationPrinterNameValidation(t *testing.T) {
	f := setupStation(t)
	const poll = `{` + stationA + `,"ready":true,"printerName":"`
	name := strings.Repeat("Б", 100)
	f.request("/poll", poll+name+`"}`, 200)
	f.request("/poll", poll+name+`Б"}`, 400)
	f.request("/poll", poll+`Бар\nP83"}`, 400)
	f.expect("", "", `{"online":true,"printerName":"`+name+`"}`)
	for _, private := range []string{"", "station-device-id-1", "BT 01:23:45:67:89:AB", "POS 192.168.10.11",
		"https://printer.local", "P83 ddc21e55-2be2-4c80-a422-43527ade63a9"} {
		f.request("/poll", poll+private+`"}`, 200)
		f.expect("", "", `{"online":true}`)
	}
}

func TestReceiptStationPrinterNameMigration(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", pollA, 200)
	// Recreate the previous schema in this test's in-memory database.
	wsExec(t, db, `ALTER TABLE receipt_stations DROP COLUMN printer_name`)
	createTables()
	f.expect("", "", `{"online":true}`)
	f.request("/poll", `{`+stationA+`,"ready":true,"printerName":"Бар"}`, 200)
	createTables()
	f.expect("", "", `{"online":true,"printerName":"Бар"}`)
}

func TestReceiptStationScopeAndDisable(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", `{"ready":true}`, 400)
	f.request("/poll", `{`+stationA+`}`, 400)
	f.request("/poll", pollA, 200)
	for _, body := range []string{
		`{"saleId":100,"requestId":"auto-101"}`, `{"saleId":100,"test":true,"requestId":"manual-request-1234"}`,
		`{"saleId":0,"test":true,"requestId":"auto-0"}`, `{"saleId":0,"requestId":"manual-request-1234"}`,
	} {
		f.request("/jobs", body, 400)
	}
	f.request("/jobs", `{"saleId":103,"requestId":"auto-103"}`, 404)
	f.request("/jobs", `{"saleId":102,"requestId":"auto-102"}`, 404)
	f.expect("/jobs", testPrint, `{"id":1,"status":"queued"}`)
	f.request("/jobs", `{"saleId":101,"requestId":"manual-request-6789"}`, 409)
	if w := receiptTestRequest(f.Engine, "POST", stationPath+"/poll", pollB, 8, receiptTestB); w.Code != 403 {
		t.Fatalf("worker gained access via foreign point header: %d", w.Code)
	}
	if w := receiptTestRequest(f.Engine, "GET", stationPath+"/jobs/1", "", 7, receiptTestB); w.Code != 404 {
		t.Fatalf("job visible from another point: %d", w.Code)
	}
	if w := receiptTestRequest(f.Engine, "POST", stationPath+"/poll", pollA, 7, receiptTestB); w.Code != 200 || w.Body.String() != `{"job":null,"online":true}` {
		t.Fatalf("another point intercepted a receipt: %d %s", w.Code, w.Body)
	}
	wsExec(t, db, `UPDATE receipt_settings SET shop_font='serif', shop_size='small', show_brand=0 WHERE account_id=?`, receiptTestA)
	f.expect("/poll", pollA, `{"job":{"appearance":{"shopName":"Кофейня","shopFont":"serif","shopSize":"small","showBrand":false},"id":1,"saleId":0,"test":true},"online":true}`)
	f.expect("/jobs/1/finish", `{`+stationA+`,"status":"failed"}`, `{"id":1,"status":"failed"}`)
	f.expect("/jobs", autoSale, `{"id":2,"status":"queued"}`)
	if w := receiptTestRequest(f.Engine, "PUT", "/settings/receipts", `{"enabled":false}`, 7, receiptTestA); w.Code != 200 {
		t.Fatalf("disable receipts: %d %s", w.Code, w.Body)
	}
	f.request("/jobs", autoSale, 409)
	f.request("/poll", pollA, 409)
	f.request("", "", 409)
	if w := receiptTestRequest(f.Engine, "PUT", "/settings/receipts", `{"enabled":true}`, 7, receiptTestA); w.Code != 200 {
		t.Fatalf("enable receipts: %d %s", w.Code, w.Body)
	}
	f.expect("", "", `{"online":false}`)
	f.expect("/poll", pollB, `{"job":null,"online":true}`)
	f.expect("/jobs/2", "", `{"id":2,"status":"expired"}`)
}

func TestReceiptStationTimeouts(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", pollA, 200)
	f.request("/jobs", autoSale, 200)
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-13`)
	f.expect("", "", `{"online":false}`)
	f.expect("/poll", pollB, `{"job":null,"online":true}`)
	f.expect("/jobs/1", "", `{"id":1,"status":"expired"}`)
	f.request("/jobs", copySale, 200)
	wsExec(t, db, `UPDATE receipt_print_jobs SET updated_at=updated_at-16 WHERE id=2`)
	f.expect("/poll", pollB, `{"job":null,"online":true}`)
	f.expect("/jobs/2", "", `{"id":2,"status":"expired"}`)
	f.request("/jobs", `{"saleId":101,"requestId":"auto-101"}`, 200)
	if got := f.request("/poll", pollB, 200); !strings.Contains(got, `"paymentType":"transfer"`) {
		t.Fatalf("missing transfer receipt: %s", got)
	}
	wsExec(t, db, `UPDATE receipt_print_jobs SET updated_at=updated_at-61 WHERE id=3`)
	f.expect("/jobs/3", "", `{"id":3,"status":"unknown"}`)
	f.request("/jobs/3/finish", `{`+stationB+`,"status":"sent"}`, 409)
	f.expect("/poll", pollB, `{"job":null,"online":true}`)
	f.expect("/jobs", `{"saleId":101,"requestId":"auto-101"}`, `{"id":3,"status":"unknown"}`)
}

func TestReceiptStationConcurrent(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", pollA, 200)
	parallel := func(path, body string) []string {
		t.Helper()
		var wg sync.WaitGroup
		responses := make([]string, 8)
		for i := range responses {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				w := receiptTestRequest(f.Engine, "POST", stationPath+path, body, 8, receiptTestA)
				if w.Code != 200 {
					t.Errorf("%s: %d %s", path, w.Code, w.Body)
				}
				responses[i] = w.Body.String()
			}(i)
		}
		wg.Wait()
		return responses
	}
	for _, got := range parallel("/jobs", autoSale) {
		if got != `{"id":1,"status":"queued"}` {
			t.Fatalf("duplicate job: %s", got)
		}
	}
	claims := 0
	for _, got := range parallel("/poll", pollA) {
		if strings.Contains(got, `"receipt":`) {
			claims++
		}
	}
	if claims != 1 {
		t.Fatalf("got %d claims, want exactly one", claims)
	}
}

func TestReceiptStationRechecksPaidSaleBeforeDelivery(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", pollA, 200)
	f.request("/jobs", autoSale, 200)
	wsExec(t, db, `UPDATE sales SET payment_type='debt' WHERE id=100`)
	f.expect("/poll", pollA, `{"job":null,"online":true}`)
	f.expect("/jobs/1", "", `{"id":1,"status":"failed"}`)
}

func TestReceiptStationSlowPrinter(t *testing.T) {
	f := setupStation(t)
	f.request("/poll", pollA, 200)
	f.request("/jobs", autoSale, 200)
	f.request("/poll", pollA, 200)
	f.request("/jobs", testPrint, 200)
	f.request("/jobs", `{"saleId":101,"requestId":"auto-101"}`, 200)
	// Station A was writing for 13 seconds. One waiting job has already
	// expired, the other only just arrived before the heartbeat timed out.
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-13`)
	wsExec(t, db, `UPDATE receipt_print_jobs SET updated_at=updated_at-16 WHERE id=2`)
	f.expect("/jobs/1/finish", `{`+stationA+`,"status":"sent"}`, `{"id":1,"status":"sent"}`)
	f.expect("", "", `{"online":true}`)
	if got := f.request("/poll", pollA, 200); !strings.Contains(got, `"saleId":101`) {
		t.Fatal(got)
	}
	f.expect("/jobs/2", "", `{"id":2,"status":"expired"}`)
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-13`)
	f.request("/jobs/1/finish", `{`+stationA+`,"status":"sent"}`, 200)
	f.expect("", "", `{"online":false}`)
	f.request("/poll", pollB, 200)
	f.request("/jobs/3/finish", `{`+stationA+`,"status":"sent"}`, 200)
	f.request("/poll", pollA, 409)
}

func TestReceiptStationHeartbeatOnly(t *testing.T) {
	f := setupStation(t)
	const heartbeat = `{` + stationA + `,"ready":true,"heartbeatOnly":true}`
	f.request("/poll", heartbeat, 409)
	f.expect("", "", `{"online":false}`)
	f.request("/poll", pollA, 200)
	f.request("/jobs", autoSale, 200)
	f.request("/poll", pollA, 200)
	f.request("/jobs", testPrint, 200)
	f.request("/poll", `{`+stationB+`,"ready":true,"heartbeatOnly":true}`, 409)
	f.request("/poll", `{`+stationA+`,"ready":false,"heartbeatOnly":true}`, 400)
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-8`)
	f.expect("/poll", heartbeat, `{"job":null,"online":true}`)
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-8`)
	f.expect("", "", `{"online":true}`)
	f.expect("/jobs/1", "", `{"id":1,"status":"claimed"}`)
	f.expect("/jobs/2", "", `{"id":2,"status":"queued"}`)
	wsExec(t, db, `UPDATE receipt_stations SET last_seen=last_seen-13`)
	f.request("/poll", heartbeat, 409)
	f.expect("", "", `{"online":false}`)
	f.request("/poll", pollA, 200)
	f.request("/poll", stopA, 200)
	f.request("/poll", heartbeat, 409)
	f.expect("", "", `{"online":false}`)
}
