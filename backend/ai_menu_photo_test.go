package main

import (
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"strings"
	"testing"
)

func menuPhotoFixture(t *testing.T, format string) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	var b bytes.Buffer
	var err error
	if format == "png" {
		err = png.Encode(&b, img)
	} else {
		err = jpeg.Encode(&b, img, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	return "data:image/" + format + ";base64," + base64.StdEncoding.EncodeToString(b.Bytes())
}

func menuPhotoAnswer(text, reason string) string {
	body, _ := json.Marshal(map[string]any{
		"choices": []map[string]any{{"finish_reason": reason, "message": map[string]string{"content": text}}},
		"usage":   map[string]any{"cost_rub": 1.5, "total_tokens": 100},
	})
	return string(body)
}

func TestMenuPhotoImportIsPreviewOnly(t *testing.T) {
	r := stockRouter(t)
	r.POST("/ai/menu/parse-photo", parseMenuPhotoAI)
	wsExec(t, db, `INSERT INTO ai_account_settings(owner_account_id,api_key,model,base_url,vpn_mode,vpn_key,updated_at)
		VALUES (1,'test-secret','test-vision','https://api.aitunnel.ru/v1','default','','')`)
	imageData := menuPhotoFixture(t, "png")
	calls, status := 0, 200
	const answer = `{"categories":[{"name":"Кофе","type":"Посторонний","dishes":[
		{"name":"Латте  250 мл","price":250.50,"cost":2,"recipe":[{"name":"invented"}]},
		{"name":"Латте 350 мл","price":300}]},{"name":"","dishes":[{"name":"Чай","price":null}]}]}`
	old := aiDirectTransport
	t.Cleanup(func() { aiDirectTransport = old })
	aiDirectTransport = &http.Transport{TLSNextProto: make(map[string]func(string, *tls.Conn) http.RoundTripper)}
	aiDirectTransport.RegisterProtocol("https", aiTestTransport(func(req *http.Request) (*http.Response, error) {
		calls++
		var data struct {
			Model    string
			Messages []struct{ Content json.RawMessage }
		}
		if req.URL.String() != "https://api.aitunnel.ru/v1/chat/completions" || req.Header.Get("Authorization") != "Bearer test-secret" ||
			json.NewDecoder(req.Body).Decode(&data) != nil || data.Model != "test-vision" || len(data.Messages) != 2 ||
			!strings.Contains(string(data.Messages[1].Content), imageData) {
			t.Fatal("wrong vision provider, image or credentials")
		}
		body := menuPhotoAnswer(answer, "stop")
		if status != 200 {
			body = `{"error":{"message":"test-secret"}}`
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
	}))
	request := func(data string, code int) string {
		t.Helper()
		w := aiSettingsTestRequest(r, "POST", "/ai/menu/parse-photo", data)
		if w.Code != code || strings.Contains(w.Body.String(), "test-secret") || strings.Contains(w.Body.String(), imageData) {
			t.Fatalf("unexpected response %d: %.200s", w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	payload := `{"image":"` + imageData + `","defaultCategory":"Напитки","defaultType":"Кафе","apiKey":"injected","model":"injected"}`
	request(payload, 403)
	wsExec(t, db, `UPDATE users SET role='branch_admin' WHERE id=11`)
	for _, bad := range []string{"https://example.com/image.jpg", "data:image/png;base64,abc!", "data:image/png;base64,YQ==", strings.Replace(imageData, "png", "jpeg", 1), "data:image/png;base64," + base64.StdEncoding.EncodeToString(make([]byte, menuPhotoMaxBytes+1))} {
		request(`{"image":"`+bad+`"}`, 400)
	}
	request(payload+`{}`, 400)
	if calls != 0 {
		t.Fatal("billed an invalid request")
	}
	body := request(payload, 200)
	var out menuPhotoDraft
	if json.Unmarshal([]byte(body), &out) != nil || len(out.Categories) != 2 ||
		out.Categories[0].Type != "Кафе" || len(out.Categories[0].Dishes) != 2 ||
		out.Categories[1].Name != "Напитки" || len(out.Categories[1].Dishes) != 1 {
		t.Fatal(body)
	}
	coffee, tea := out.Categories[0].Dishes[0], out.Categories[1].Dishes[0]
	if coffee.Name != "Латте 250 мл" || coffee.Price == nil || *coffee.Price != 250.50 || tea.Price != nil || len(tea.Warnings) == 0 ||
		strings.Count(body, `"recipe":[]`) != 3 || strings.Contains(body, "invented") || strings.Contains(body, "cost") {
		t.Fatal(body)
	}
	status = 402
	if errBody := request(payload, 502); !strings.Contains(errBody, "баланс") {
		t.Fatal(errBody)
	}
	if calls != 2 || wsCount(t, db, "SELECT count(*) FROM menu_products") != 0 || wsCount(t, db, "SELECT count(*) FROM product_recipes") != 0 ||
		wsCount(t, db, "SELECT count(*) FROM warehouse_items") != 1 ||
		wsCount(t, db, "SELECT count(*) FROM ai_usage_daily WHERE owner_account_id=1 AND calls=1 AND rub_nano=1500000000") != 1 {
		t.Fatal("catalog write or incorrect billing")
	}
}

func TestMenuPhotoRejectsIncompleteResponses(t *testing.T) {
	if !validMenuPhoto(menuPhotoFixture(t, "jpeg")) {
		t.Fatal("jpeg rejected")
	}
	const body = `{"categories":[{"name":"Кофе","dishes":[{"name":"Латте","price":250}]}]}`
	for _, answer := range []string{
		"{}", menuPhotoAnswer(body, "length"), menuPhotoAnswer(body, "content_filter"),
		menuPhotoAnswer(body[:len(body)-1], "stop"), menuPhotoAnswer(`{"categories":[]}`, "stop"),
		menuPhotoAnswer(strings.Replace(body, "Латте", " ", 1), "stop"),
		menuPhotoAnswer(strings.Replace(body, "Латте", "key-secret", 1), "stop"),
		menuPhotoAnswer(strings.Replace(body, "250", "-50", 1), "stop"),
		menuPhotoAnswer(strings.Replace(body, "250", "1.111", 1), "stop"),
	} {
		if _, err := decodeMenuPhoto([]byte(answer), menuPhotoRequest{}, aiConfig{APIKey: "key-secret"}); err == nil {
			t.Fatal("accepted unusable output", answer)
		}
	}
}
