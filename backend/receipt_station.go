package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
)

// Seconds, on the server clock. A missed acknowledgment must never cause a
// second print. Only an explicit copy, with a new request ID, may do that.
const (
	stationLeaseSeconds = 12
	stationQueueSeconds = 15
	stationClaimSeconds = 60
)

var stationIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,96}$`)
var stationAddressPattern = regexp.MustCompile(`(?i)://|(?:[a-f0-9]{2}[:-]){5}[a-f0-9]{2}|(?:[0-9]{1,3}\.){3}[0-9]{1,3}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32}`)

type stationInput struct {
	StationID     string  `json:"stationId"`
	PrinterName   *string `json:"printerName"`
	Ready         *bool   `json:"ready"`
	HeartbeatOnly bool    `json:"heartbeatOnly"`
	SaleID        int     `json:"saleId"`
	Test          bool    `json:"test"`
	RequestID     string  `json:"requestId"`
	Status        string  `json:"status"`
}

type stationRequest struct {
	ctx           context.Context
	tx            *sql.Tx
	point, jobID  int
	activeKey     string
	printerName   string
	lastSeen, now int64
	input         stationInput
}

type stationError struct {
	code    int
	message string
}

func (e stationError) Error() string { return e.message }

func registerReceiptStation(auth *gin.RouterGroup) {
	station := auth.Group("/receipts/station")
	station.GET("", stationHandler((*stationRequest).status))
	station.POST("/poll", stationHandler((*stationRequest).poll))
	station.POST("/jobs", stationHandler((*stationRequest).enqueue))
	station.GET("/jobs/:id", stationHandler((*stationRequest).job))
	station.POST("/jobs/:id/finish", stationHandler((*stationRequest).finish))
}

// Use the same point checks for reporting, printing and acknowledgment.
// Parse before acquiring SQLite's single connection. Never send a job over
// the network until its claim is durably committed.
func stationHandler(action func(*stationRequest) (any, error)) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		_, point, ok := cashierPoint(c)
		if !ok {
			return
		}
		s := stationRequest{ctx: c.Request.Context(), point: point, jobID: parsePositiveInt(c.Param("id"))}
		if c.Request.Method == http.MethodPost {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2048)
			if c.ShouldBindJSON(&s.input) != nil {
				c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте параметры печати."})
				return
			}
		}
		result, err := s.run(action)
		if e, ok := err.(stationError); ok {
			c.JSON(e.code, gin.H{"error": e.message})
		} else if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось проверить очередь печати."})
		} else {
			c.JSON(http.StatusOK, result)
		}
	}
}

func (s *stationRequest) run(action func(*stationRequest) (any, error)) (any, error) {
	tx, err := db.BeginTx(s.ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	s.tx, s.now = tx, time.Now().Unix()
	err = tx.QueryRowContext(s.ctx, `
		SELECT COALESCE(st.station_key,''),COALESCE(st.last_seen,0),COALESCE(st.printer_name,'')
		FROM receipt_settings rs LEFT JOIN receipt_stations st ON st.account_id=rs.account_id
		WHERE rs.account_id=? AND rs.enabled=1`, s.point).Scan(&s.activeKey, &s.lastSeen, &s.printerName)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, stationError{409, "Сначала включите выдачу чеков в настройках точки."}
	}
	if err != nil {
		return nil, err
	}
	result, err := action(s)
	if err != nil {
		return nil, err
	}
	return result, tx.Commit()
}

func (s *stationRequest) online() bool {
	return s.lastSeen > s.now-stationLeaseSeconds
}

func (s *stationRequest) status() (any, error) {
	response := gin.H{"online": s.online()}
	if s.online() && s.printerName != "" {
		response["printerName"] = s.printerName
	}
	return response, nil
}

func releaseReceiptStation(ctx context.Context, tx *sql.Tx, point int) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM receipt_stations WHERE account_id=?`, point); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE receipt_print_jobs SET status='expired' WHERE account_id=? AND status='queued'`, point)
	return err
}

func stationKey(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:])
}

func (s *stationRequest) poll() (any, error) {
	if s.input.Ready == nil || (s.input.HeartbeatOnly && !*s.input.Ready) || !stationIDPattern.MatchString(s.input.StationID) {
		return nil, stationError{400, "Проверьте параметры станции печати."}
	}
	key := stationKey(s.input.StationID)
	if s.online() && key != s.activeKey {
		return nil, stationError{409, "На этой точке уже работает другая станция печати."}
	}
	ready := *s.input.Ready
	response := gin.H{"online": ready, "job": nil}
	if s.input.HeartbeatOnly {
		// During a long write, renew only the existing lease. A delayed
		// heartbeat cannot restart a station or consume another job.
		if !s.online() {
			return nil, stationError{409, "Станция печати больше не в сети."}
		}
		_, err := s.tx.ExecContext(s.ctx, `UPDATE receipt_stations SET last_seen=?
			WHERE account_id=? AND station_key=?`, s.now, s.point, key)
		return response, err
	}
	if !ready {
		if s.activeKey != key {
			return response, nil
		}
		return response, releaseReceiptStation(s.ctx, s.tx, s.point)
	}
	// Older clients omit the label. Never inherit it from an expired lease.
	name := ""
	if s.input.PrinterName != nil {
		name = strings.TrimSpace(*s.input.PrinterName)
		if utf8.RuneCountInString(name) > 100 || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return nil, stationError{400, "Название принтера должно содержать до 100 символов в одной строке."}
		}
		// Some drivers put a hardware address in the advertised device name.
		// Suppress the label in that case, without interrupting the print queue.
		if strings.Contains(name, s.input.StationID) || stationAddressPattern.MatchString(name) {
			name = ""
		}
	} else if s.online() {
		name = s.printerName
	}
	if !s.online() && s.activeKey != "" {
		// Expire pending jobs even if the same device reappears later.
		if err := releaseReceiptStation(s.ctx, s.tx, s.point); err != nil {
			return nil, err
		}
	}
	// Most idle polls are read-only. Bound the partial queue index even on
	// a busy station that never disconnects while jobs time out.
	if name != s.printerName || s.now-s.lastSeen >= stationLeaseSeconds/3 {
		_, err := s.tx.ExecContext(s.ctx, `
			INSERT INTO receipt_stations(account_id,station_key,last_seen,printer_name) VALUES (?,?,?,?)
			ON CONFLICT(account_id) DO UPDATE SET station_key=excluded.station_key,last_seen=excluded.last_seen,
				printer_name=excluded.printer_name`, s.point, key, s.now, name)
		if err != nil {
			return nil, err
		}
		_, err = s.tx.ExecContext(s.ctx, `UPDATE receipt_print_jobs SET status='expired'
			WHERE account_id=? AND status='queued' AND updated_at<=?`, s.point, s.now-stationQueueSeconds)
		if err != nil {
			return nil, err
		}
	}
	var id, saleID int
	err := s.tx.QueryRowContext(s.ctx, `
		SELECT id,sale_id FROM receipt_print_jobs WHERE account_id=? AND station_key=?
		AND status='queued' AND updated_at>? ORDER BY id LIMIT 1`, s.point, key, s.now-stationQueueSeconds).Scan(&id, &saleID)
	if errors.Is(err, sql.ErrNoRows) {
		return response, nil
	}
	if err != nil {
		return nil, err
	}
	job := gin.H{"id": id, "saleId": saleID, "test": saleID == 0}
	status := "claimed"
	if saleID == 0 {
		cfg, err := readReceiptSettings(s.ctx, s.tx, s.point)
		if err != nil {
			return nil, err
		}
		job["appearance"] = cfg.receiptAppearance
	} else {
		// Re-read the paid sale under this transaction. Never accept arbitrary
		// print data and never call the external receipt gateway here.
		_, receipt, err := loadPurchaseReceipt(s.ctx, s.tx, s.point, saleID)
		if errors.Is(err, sql.ErrNoRows) {
			status = "failed"
		} else if err != nil {
			return nil, err
		} else {
			job["receipt"] = receipt
		}
	}
	result, err := s.tx.ExecContext(s.ctx, `
		UPDATE receipt_print_jobs SET status=?,updated_at=? WHERE account_id=? AND id=? AND status='queued'`,
		status, s.now, s.point, id)
	if err != nil {
		return nil, err
	}
	if n, _ := result.RowsAffected(); n == 1 && status == "claimed" {
		response["job"] = job
	}
	return response, nil
}

type printJobStatus struct {
	ID      int    `json:"id"`
	Status  string `json:"status"`
	saleID  int
	updated int64
}

func (s *stationRequest) readJob(row *sql.Row) (printJobStatus, error) {
	var job printJobStatus
	err := row.Scan(&job.ID, &job.Status, &job.saleID, &job.updated)
	if job.Status == "queued" && job.updated <= s.now-stationQueueSeconds {
		job.Status = "expired"
	} else if job.Status == "claimed" && job.updated <= s.now-stationClaimSeconds {
		job.Status = "unknown"
	}
	return job, err
}

func (s *stationRequest) job() (any, error) {
	job, err := s.readJob(s.tx.QueryRowContext(s.ctx, `
		SELECT id,status,sale_id,updated_at FROM receipt_print_jobs WHERE account_id=? AND id=?`, s.point, s.jobID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, stationError{404, "Задание печати не найдено."}
	}
	return job, err
}

func (s *stationRequest) enqueue() (any, error) {
	in := s.input
	validID := stationIDPattern.MatchString(in.RequestID)
	if strings.HasPrefix(in.RequestID, "auto-") {
		validID = !in.Test && in.RequestID == "auto-"+strconv.Itoa(in.SaleID)
	}
	if !validID || in.SaleID < 0 || in.Test != (in.SaleID == 0) {
		return nil, stationError{400, "Выберите оплаченный заказ или пробный чек."}
	}
	previous, err := s.readJob(s.tx.QueryRowContext(s.ctx, `
		SELECT id,status,sale_id,updated_at FROM receipt_print_jobs WHERE account_id=? AND request_id=?`, s.point, in.RequestID))
	if err == nil {
		if previous.saleID != in.SaleID {
			return nil, stationError{409, "Этот запрос уже используется для другого чека."}
		}
		return previous, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if !s.online() {
		return nil, stationError{409, "Станция печати недоступна. Откройте Okvion на устройстве с принтером."}
	}
	if !in.Test {
		var paid bool
		err = s.tx.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM active_sales WHERE account_id=? AND id=?
			AND payment_type IN ('cash','transfer'))`, s.point, in.SaleID).Scan(&paid)
		if err != nil {
			return nil, err
		}
		if !paid {
			return nil, stationError{404, errReceiptUnavailable}
		}
	}
	var duplicate bool
	err = s.tx.QueryRowContext(s.ctx, `SELECT EXISTS(
		SELECT 1 FROM receipt_print_jobs WHERE account_id=? AND sale_id=? AND updated_at>?
		AND (status='claimed' OR (status='queued' AND updated_at>?) OR (status='sent' AND updated_at>?)))`,
		s.point, in.SaleID, s.now-stationClaimSeconds, s.now-stationQueueSeconds, s.now-3).Scan(&duplicate)
	if err != nil {
		return nil, err
	}
	if duplicate {
		return nil, stationError{409, "Чек уже отправлен на станцию. Проверьте ленту перед повтором."}
	}
	// Keep automatic sale IDs for the lifetime of the point. Manual copy
	// and test keys only need a retry window.
	_, err = s.tx.ExecContext(s.ctx, `DELETE FROM receipt_print_jobs WHERE account_id=?
		AND request_id NOT GLOB 'auto-*' AND updated_at<?`, s.point, s.now-7*86400)
	if err != nil {
		return nil, err
	}
	result, err := s.tx.ExecContext(s.ctx, `INSERT INTO receipt_print_jobs(account_id,station_key,request_id,sale_id,status,updated_at)
		VALUES (?,?,?,?,'queued',?)`, s.point, s.activeKey, in.RequestID, in.SaleID, s.now)
	if err != nil {
		return nil, err
	}
	id, err := result.LastInsertId()
	return printJobStatus{ID: int(id), Status: "queued"}, err
}

func (s *stationRequest) finish() (any, error) {
	in := s.input
	if !stationIDPattern.MatchString(in.StationID) || (in.Status != "sent" && in.Status != "failed" && in.Status != "unknown") {
		return nil, stationError{400, "Проверьте результат печати."}
	}
	// A slow printer may outlast its lease. The original claimant alone can
	// acknowledge the job, and an acknowledgment retry cannot change its result.
	key := stationKey(in.StationID)
	if in.Status == "sent" && key == s.activeKey {
		// While writing to the device the station cannot poll. A fresh success
		// confirms liveness. Keep the queue's original deadlines, and never
		// recreate a released lease or renew one on an acknowledgment retry.
		_, err := s.tx.ExecContext(s.ctx, `UPDATE receipt_stations SET last_seen=?
			WHERE account_id=? AND station_key=? AND EXISTS (
				SELECT 1 FROM receipt_print_jobs WHERE account_id=? AND id=? AND status='claimed'
				AND station_key=? AND updated_at>?)`,
			s.now, s.point, key, s.point, s.jobID, key, s.now-stationClaimSeconds)
		if err != nil {
			return nil, err
		}
	}
	result, err := s.tx.ExecContext(s.ctx, `UPDATE receipt_print_jobs SET status=?,
		updated_at=CASE WHEN status='claimed' THEN ? ELSE updated_at END
		WHERE account_id=? AND id=? AND station_key=? AND updated_at>? AND status IN ('claimed',?)`,
		in.Status, s.now, s.point, s.jobID, key, s.now-stationClaimSeconds, in.Status)
	if err != nil {
		return nil, err
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return nil, stationError{409, "Задание уже закрыто или получено другой станцией."}
	}
	return printJobStatus{ID: s.jobID, Status: in.Status}, nil
}
