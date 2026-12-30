package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// График работы носит справочный характер. Только время начала дня влияет
// на отнесение чека к дате. Денежная смена и выбор кассира независимы от него.
type businessDaySettings struct {
	DayStartHour   int    `json:"dayStartHour"`
	DayStartMinute int    `json:"dayStartMinute"`
	OpensAt        string `json:"opensAt"`
	ClosesAt       string `json:"closesAt"`
}

func readBusinessDay(q saleReader, point int) (businessDaySettings, error) {
	var d businessDaySettings
	err := q.QueryRow(`SELECT IFNULL(day_start_hour,0), day_start_minute, opens_at, closes_at
		FROM account_settings WHERE account_id=?`, point).Scan(&d.DayStartHour, &d.DayStartMinute, &d.OpensAt, &d.ClosesAt)
	if err == sql.ErrNoRows {
		return businessDaySettings{}, nil
	}
	if d.DayStartHour < 0 || d.DayStartHour > 23 {
		d.DayStartHour = 0
	}
	return d, err
}

func (d businessDaySettings) startMinutes() int {
	return d.DayStartHour*60 + d.DayStartMinute
}

// Сравниваем местное время на часах, как date(...,'localtime','-N minutes')
// в SQLite. На границе месяца и при смене часового пояса важна местная дата.
func (d businessDaySettings) date(at time.Time) time.Time {
	local := at.Local()
	if local.Hour()*60+local.Minute() < d.startMinutes() {
		return local.AddDate(0, 0, -1)
	}
	return local
}

// Пустое смещение означает календарный день. Ошибку чтения настроек нельзя
// подменять им, иначе все ночные продажи попадут в другой период.
func dayOffset(q saleReader, point int) (string, error) {
	d, err := readBusinessDay(q, point)
	if err != nil || d.startMinutes() == 0 {
		return "", err
	}
	return fmt.Sprintf(",'-%d minutes'", d.startMinutes()), nil
}

func (d businessDaySettings) respond(c *gin.Context, saved bool) {
	_, offset := time.Now().Zone()
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, struct {
		businessDaySettings
		UTCOffsetMinutes int  `json:"utcOffsetMinutes"`
		OK               bool `json:"ok,omitempty"`
	}{d, offset / 60, saved})
}

// При быстром переключении точки заголовок и параметры старого запроса
// могут разойтись. В этом случае не применяем настройки к другой точке.
func businessDayPoint(c *gin.Context) (int, bool) {
	_, point, ok := cashierPoint(c)
	if !ok {
		return 0, false
	}
	for _, values := range [][]string{c.Request.Header.Values("X-Data-Account-ID"), c.QueryArray("accountId"), c.QueryArray("dataAccountId")} {
		for _, raw := range values {
			if parsePositiveInt(raw) != point {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "Выберите точку заново."})
				return 0, false
			}
		}
	}
	return point, true
}

func getBusinessDaySettings(c *gin.Context) {
	point, ok := businessDayPoint(c)
	if !ok {
		return
	}
	d, err := readBusinessDay(db, point)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось загрузить настройки рабочего дня."})
		return
	}
	d.respond(c, false)
}

func setBusinessDaySettings(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	point, ok := businessDayPoint(c)
	if !ok {
		return
	}
	var body struct {
		AccountID      *int            `json:"accountId"`
		DayStartHour   *int            `json:"dayStartHour"`
		DayStartMinute *int            `json:"dayStartMinute"`
		OpensAt        json.RawMessage `json:"opensAt"`
		ClosesAt       json.RawMessage `json:"closesAt"`
	}
	// Старый клиент передаёт только час. Отсутствие минут означает :00,
	// отсутствие пары opensAt/closesAt сохраняет график без изменений.
	body.DayStartMinute = new(int)
	data, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, 4096))
	if err != nil || json.Unmarshal(data, &body) != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверные данные рабочего дня."})
		return
	}
	if body.AccountID != nil && *body.AccountID != point {
		c.JSON(http.StatusForbidden, gin.H{"error": "Выберите точку заново."})
		return
	}
	if body.DayStartHour == nil || *body.DayStartHour < 0 || *body.DayStartHour > 23 ||
		body.DayStartMinute == nil || *body.DayStartMinute < 0 || *body.DayStartMinute > 59 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите время начала дня от 00:00 до 23:59."})
		return
	}
	var d businessDaySettings
	updateHours := body.OpensAt != nil || body.ClosesAt != nil
	if updateHours {
		var opens, closes *string
		if json.Unmarshal(body.OpensAt, &opens) != nil || json.Unmarshal(body.ClosesAt, &closes) != nil ||
			opens == nil || closes == nil || (*opens != "" || *closes != "") && (!validCashierReset(*opens) || !validCashierReset(*closes)) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Укажите открытие и закрытие в формате ЧЧ:ММ или оставьте оба поля пустыми."})
			return
		}
		d.OpensAt, d.ClosesAt = *opens, *closes
	}
	err = db.QueryRow(`
		INSERT INTO account_settings(account_id, day_start_hour, day_start_minute, opens_at, closes_at)
		VALUES(?, ?, ?, ?, ?)
		ON CONFLICT(account_id) DO UPDATE SET
			day_start_hour = excluded.day_start_hour,
			day_start_minute = excluded.day_start_minute,
			opens_at = CASE WHEN ?6 THEN excluded.opens_at ELSE account_settings.opens_at END,
			closes_at = CASE WHEN ?6 THEN excluded.closes_at ELSE account_settings.closes_at END
		RETURNING day_start_hour, day_start_minute, opens_at, closes_at
	`, point, *body.DayStartHour, *body.DayStartMinute, d.OpensAt, d.ClosesAt, updateHours).
		Scan(&d.DayStartHour, &d.DayStartMinute, &d.OpensAt, &d.ClosesAt)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось сохранить настройки рабочего дня."})
		return
	}
	d.respond(c, true)
}

// Оформление (appearance) — ОБЩЕЕ на весь аккаунт. Профиль (акцент, скругление,
// стекло, шрифт и т.д.) выбирает владелец, и он применяется у всех сотрудников.
// Светлая/тёмная тема при этом остаётся индивидуальной (хранится на устройстве).

// GET /settings/appearance — читают все (чтобы применить оформление у себя).
// ownerAccountID определён в helpers.go — общий владелец для всех сотрудников.
func getAppearanceSettings(c *gin.Context) {
	raw := ""
	if oid := ownerAccountID(c); oid > 0 {
		_ = db.QueryRow(`SELECT IFNULL(appearance, '') FROM account_settings WHERE account_id = ?`, oid).Scan(&raw)
	}
	var appearance any = nil
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &appearance)
	}
	c.JSON(http.StatusOK, gin.H{"appearance": appearance})
}

// PUT /settings/appearance — сохранять оформление на весь аккаунт может
// только владелец.
func setAppearanceSettings(c *gin.Context) {
	u, ok := currentUser(c)
	if !ok || strings.ToLower(strings.TrimSpace(u.Role)) != "owner" {
		c.JSON(http.StatusForbidden, gin.H{"error": "Оформление для всех может задать только владелец"})
		return
	}

	var body struct {
		Appearance json.RawMessage `json:"appearance"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Неверные данные"})
		return
	}

	raw := strings.TrimSpace(string(body.Appearance))
	if raw == "null" {
		raw = ""
	}
	if len(raw) > 8000 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Слишком большой профиль оформления"})
		return
	}
	// Валидируем, что это корректный JSON-объект (или пусто = сброс).
	if raw != "" {
		var probe map[string]any
		if err := json.Unmarshal([]byte(raw), &probe); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Некорректный профиль оформления"})
			return
		}
	}

	oid := u.OwnerAccountID
	if oid == 0 {
		oid = u.AccountID
	}
	if _, err := db.Exec(`
		INSERT INTO account_settings(account_id, appearance) VALUES(?, ?)
		ON CONFLICT(account_id) DO UPDATE SET appearance = excluded.appearance
	`, oid, raw); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}
