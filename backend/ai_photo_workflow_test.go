package main

import (
	"context"
	"crypto/tls"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestReceiptPhotoRetryIsolationAndServerStock(t *testing.T) {
	stockRouter(t)
	wsExec(t, db, `INSERT INTO ai_account_settings(owner_account_id,api_key,model,base_url,vpn_mode,vpn_key,updated_at)
      VALUES (1,'test-secret','test-vision','https://api.aitunnel.ru/v1','default','','')`)
	wsExec(t, db, `INSERT INTO users(id,username,password,role,data_account_id) VALUES(12,'other','','branch_admin',101)`)
	wsExec(t, db, `INSERT INTO warehouse_items(id,account_id,name,unit,packaging_quantity,hidden,deleted)
    VALUES(32,101,'Молоко','ml',950,0,0),(33,202,'Молоко','ml',300,0,0),(34,101,'Молоко','ml',350,1,0),
          (35,101,'Молоко','ml',350,0,1),(36,101,'Кофе зерновой','g',500,0,0)`)

	user := 11
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("authedUserID", user) })
	const path = "/ai/warehouse/parse-photo"
	r.POST(path, parseReceiptPhotoAI)
	r.GET(path+"/:jobId", getReceiptPhotoJob)
	var calls atomic.Int32
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	old := aiDirectTransport
	aiDirectTransport = &http.Transport{TLSNextProto: make(map[string]func(string, *tls.Conn) http.RoundTripper)}
	t.Cleanup(func() {
		unblock()
		aiDirectTransport = old
	})
	img := menuPhotoFixture(t, "jpeg")
	aiDirectTransport.RegisterProtocol("https", aiTestTransport(func(req *http.Request) (*http.Response, error) {
		calls.Add(1)
		data, err := io.ReadAll(req.Body)
		txt := string(data)
		if err != nil || !strings.Contains(txt, img) || !strings.Contains(txt, "вчера") || strings.Contains(txt, "Кофе зерновой") || strings.Contains(txt, "do-not-send") || len(data) > len(img)+4500 {
			t.Error("wrong image or hint, oversized or leaked stock payload")
		}
		<-release
		const content = `{"items":[{"name":"молоко","matchedItemId":33,"purchaseQuantity":3,"purchaseUnit":"pcs","unit":"ml","basePerUnit":1000,"assumedWeight":true,"price":300}],"total":300}`
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(menuPhotoAnswer(content, "stop")))}, nil
	}))
	payload := `{"image":"` + img + `","hint":"вчера","items":[` + strings.Repeat(`{"name":"do-not-send","note":"vendor"},`, 500) + `{"name":"last"}]}`
	stockRequest(t, r, "POST", path, payload, 403, nil)
	wsExec(t, db, `INSERT INTO user_permissions(user_id,owner_account_id,workspace_id,pages) VALUES(11,1,0,'["/ai-warehouse","/warehouse"]')`)
	stockRequest(t, r, "POST", path, payload, 403, nil)
	wsExec(t, db, `UPDATE user_permissions SET pages='["/ai-warehouse","/warehouse","/expenses"]' WHERE user_id=11`)
	for _, bad := range []string{`{"image":"https://example.com/image.jpg"}`, `{"image":"data:image/jpeg;base64,YQ=="}`, payload + `{}`, strings.Replace(payload, "вчера", strings.Repeat("ё", 1001), 1)} {
		stockRequest(t, r, "POST", path, bad, 400, nil)
	}
	stockRequest(t, r, "POST", path+"?accountId=202", payload, 403, nil)
	post := func() string {
		t.Helper()
		var res struct {
			JobID string `json:"jobId"`
		}
		stockRequest(t, r, "POST", path, payload, 200, &res)
		if res.JobID == "" {
			t.Fatal("missing job id")
		}
		return res.JobID
	}
	id := post()
	get := func(expected string) receiptResult {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for {
			var job struct {
				receiptResult
				Status string `json:"status"`
			}
			stockRequest(t, r, "GET", path+"/"+id, "", 200, &job)
			if job.Status == expected {
				return job.receiptResult
			}
			if job.Status != "pending" || time.Now().After(deadline) {
				t.Fatalf("status %q (%s), want %q", job.Status, job.Note, expected)
			}
			time.Sleep(time.Millisecond)
		}
	}
	if again := post(); again != id {
		t.Fatal("same pending image billed twice")
	}
	get("pending")
	unblock()
	first := get("done")
	if len(first.Items) != 1 || first.Items[0].MatchedItemID != 32 || first.Items[0].BasePerUnit != 950 || first.Items[0].AssumedWeight || len(first.Items[0].Questions) != 0 {
		t.Fatalf("stock mismatch: %+v", first)
	}
	user = 12
	if job := get("error"); len(job.Items) != 0 {
		t.Fatal("another user saw receipt")
	}
	user = 11
	wsExec(t, db, "UPDATE users SET data_account_id=202 WHERE id=11")
	get("error")
	wsExec(t, db, "UPDATE users SET data_account_id=101 WHERE id=11")
	wsExec(t, db, "UPDATE warehouse_items SET packaging_quantity=925 WHERE id=32")
	var retry struct {
		receiptResult
		JobID  string `json:"jobId"`
		Status string `json:"status"`
	}
	stockRequest(t, r, "POST", path, payload, 200, &retry)
	if retry.JobID != id || retry.Status != "done" || len(retry.Items) != 1 || retry.Items[0].BasePerUnit != 925 ||
		get("done").Items[0].BasePerUnit != 925 || calls.Load() != 1 || wsCount(t, db, "SELECT SUM(calls) FROM ai_usage_daily") != 1 {
		t.Fatal("charged twice, changed active point, or stale package size")
	}
	receiptJobsMu.Lock()
	receiptJobs[id].at = time.Now().Add(-receiptJobTTL)
	receiptJobsMu.Unlock()
	get("error")
}

func TestReceiptPhotoChecksAndAmbiguity(t *testing.T) {
	stockRouter(t)
	cfg := aiConfig{APIKey: "private-key"}
	const fields = `{"items":[{"name":"Сироп","purchaseQuantity":1,"purchaseUnit":"л","price":150},{"name":"Лимон","purchaseQuantity":2,"purchaseUnit":"килограмма","price":245.55},{"name":"Чай","purchaseUnit":"шт","matchedItemId":31}],"total":500}`
	for _, bad := range []string{menuPhotoAnswer(fields, "length"), menuPhotoAnswer(strings.Replace(fields, "Сироп", cfg.APIKey, 1), "stop"), menuPhotoAnswer(strings.Replace(fields, "245.55", "245.555", 1), "stop"), menuPhotoAnswer(`{"items":[{}]}`, "stop")} {
		if _, err := decodeReceiptPhoto([]byte(bad), cfg); err == nil {
			t.Fatal("accepted unusable answer")
		}
	}
	draft, err := decodeReceiptPhoto([]byte(menuPhotoAnswer(fields, "stop")), cfg)
	if err != nil || !strings.Contains(draft.Note, "не совпадает") || len(draft.Items[2].Questions) < 2 || draft.Items[2].MatchedItemID != 0 {
		t.Fatalf("%v %+v", err, draft)
	}
	wsExec(t, db, `INSERT INTO warehouse_items(account_id,name,unit) VALUES(101,'Сироп','ml'),(101,'Сироп лимон','g')`)
	items, err := matchReceiptStock(context.Background(), 101, draft.Items)
	if err != nil || len(items[0].Questions) == 0 || len(draft.Items[0].Questions) != 0 || items[0].MatchedItemID != 0 || items[1].MatchedItemID != 0 || items[1].PurchaseUnit != "kg" || items[1].Unit != "g" {
		t.Fatalf("ambiguous link, mutated draft or unit conversion: %v %+v", err, items)
	}
}

func TestPhotoDeduplicationScopeAndCapacity(t *testing.T) {
	cfg := aiConfig{Model: "vision"}
	scope := photoScope{account: 1, user: 1, owner: 1}
	key := scope.key(cfg, "image", "hint")
	for _, other := range []photoKey{
		scope.key(cfg, "image", "other"),
		scope.key(cfg, "second", "hint"),
		scope.key(aiConfig{Model: "alternate"}, "image", "hint"),
		(photoScope{account: 2, user: 1, owner: 1}).key(cfg, "image", "hint"),
		(photoScope{account: 1, user: 2, owner: 1}).key(cfg, "image", "hint"),
	} {
		if key == other {
			t.Fatal("unrelated photos share an entry")
		}
	}
	call, start := beginMenuRecognition(key, true)
	if !start {
		t.Fatal("menu not started")
	}
	joined, start := beginMenuRecognition(key, true)
	if start || joined != call {
		t.Fatal("concurrent recognition not shared")
	}
	finishMenuRecognition(key, call)
	select {
	case <-joined.done:
	default:
		t.Fatal("waiting caller not notified")
	}
	if len(menuPhotos.active) != 0 {
		t.Fatal("menu response retained after completion")
	}
	oldDrafts := menuPhotos.recent
	menuPhotos.recent = make(map[photoKey]*menuRecognition)
	t.Cleanup(func() { menuPhotos.recent = oldDrafts })
	for i := 0; i <= maxMenuDrafts; i++ {
		k := key
		k.scope.user = i + 1
		call, start := beginMenuRecognition(k, true)
		if !start {
			t.Fatal("another user saw a previous draft")
		}
		call.draft.Categories = []menuPhotoCategory{{Name: "Кофе"}}
		finishMenuRecognition(k, call)
	}
	if len(menuPhotos.recent) != maxMenuDrafts || menuPhotos.recent[key] != nil {
		t.Fatal("menu cache did not evict oldest draft")
	}
	key.scope.user = maxMenuDrafts + 1
	menuPhotos.recent[key].at = time.Now().Add(-menuPhotoTTL)
	expired, start := beginMenuRecognition(key, true)
	if !start {
		t.Fatal("expired menu reused")
	}
	finishMenuRecognition(key, expired)

	receiptJobsMu.Lock()
	old := receiptJobs
	receiptJobs = make(map[string]*receiptJob)
	receiptJobsMu.Unlock()
	t.Cleanup(func() { receiptJobsMu.Lock(); receiptJobs = old; receiptJobsMu.Unlock() })
	now := time.Now()
	for i := 0; i <= maxReceiptJobs; i++ {
		k := key
		k.scope.user = i + 1
		id, start := beginReceiptJob(k, now.Add(time.Duration(i)*time.Second))
		if !start {
			t.Fatal("failed to start receipt")
		}
		receiptJobs[id].status = "error"
	}
	if len(receiptJobs) > maxReceiptJobs {
		t.Fatal("receipt cache not bounded")
	}
	if _, start := beginReceiptJob(key, now.Add(2*receiptJobTTL)); !start || len(receiptJobs) != 1 {
		t.Fatal("expired entries not removed")
	}
}
