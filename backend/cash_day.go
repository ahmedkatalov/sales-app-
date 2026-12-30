package main

import (
	"database/sql"
	"errors"
	"time"
)

var errCashShiftRequired = errors.New("Смена закрыта или изменилась. Обновите кассу и укажите начальный остаток.")

// Все границы определяются одним снимком времени и настроек текущей точки.
// Дата открытия пересчитывается с действующей настройкой, как в отчётах.
type cashDay struct {
	start     time.Time
	now       time.Time
	shiftID   int
	expiredAt time.Time
}

func (d cashDay) date() string { return d.start.Format(time.DateOnly) }

func readCashDay(tx *sql.Tx, accID int, now time.Time) (cashDay, error) {
	settings, err := readBusinessDay(tx, accID)
	if err != nil {
		return cashDay{}, err
	}
	startOf := func(stamp time.Time) time.Time {
		day := settings.date(stamp)
		return time.Date(day.Year(), day.Month(), day.Day(), settings.DayStartHour, settings.DayStartMinute, 0, 0, time.Local)
	}
	d := cashDay{start: startOf(now), now: now}
	var id int
	var opened int64
	// SQLite понимает и RFC3339 со смещением, и старые даты в формате UTC.
	err = tx.QueryRow(`SELECT id, CAST(strftime('%s', opened_at) AS INTEGER)
		FROM cash_shifts WHERE account_id=? AND status='open' ORDER BY id DESC LIMIT 1`, accID).Scan(&id, &opened)
	if err == sql.ErrNoRows {
		return d, nil
	}
	if err != nil {
		return d, err
	}
	at := time.Unix(opened, 0)
	if at.After(now) {
		return d, errors.New("Время открытия смены позже текущего. Проверьте часы сервера.")
	}
	if at.Before(d.start) {
		// Кассу могли не открывать несколько дней. Завершаем именно первый
		// рабочий день смены, а не день, предшествующий первому запросу.
		d.expiredAt = startOf(at).AddDate(0, 0, 1)
	} else {
		d.shiftID = id
	}
	return d, nil
}

// Вызывается до записи операции в той же транзакции. Старые клиенты могут
// не знать ID, но без активной смены проводить операции всё равно нельзя.
func requireCurrentCashShift(tx *sql.Tx, accID, shiftID int, now time.Time) error {
	d, err := readCashDay(tx, accID, now)
	if err != nil {
		return err
	}
	if d.shiftID == 0 || shiftID != 0 && shiftID != d.shiftID {
		return errCashShiftRequired
	}
	return nil
}

// Сначала сворачиваем прошлую смену, затем в этой же транзакции можно
// открыть новую. Вручную считают только кассиры: автоматическая граница
// фиксирует учётную сумму, оставляя факт и расхождение неопределёнными.
func advanceCashDay(tx *sql.Tx, accID int, now time.Time) (cashDay, error) {
	d, err := readCashDay(tx, accID, now)
	if err != nil || d.expiredAt.IsZero() {
		return d, err
	}
	// В readOpenShift верхняя граница включительна, точность SQLite datetime
	// и времени записи операций — секунда. Ровно в момент сброса уже новый день.
	last := d.expiredAt.Add(-time.Second)
	s, err := readOpenShift(tx, accID, last.Format(time.RFC3339))
	if err != nil {
		return d, err
	}
	return d, finishCashShift(tx, accID, s, d.expiredAt, "", nil, s.Note)
}

func finishCashShift(tx *sql.Tx, accID int, s *cashShiftView, at time.Time, by string, counted *float64, note string) error {
	var difference *float64
	if counted != nil {
		diff := roundMoney(*counted - s.Expected)
		difference = &diff
	}
	res, err := tx.Exec(`
		UPDATE cash_shifts SET status='closed', closed_by=?, closed_at=?,
			cash_sales=?, cash_in=?, cash_out=?, cash_expenses=?, owner_cash=?, debt_cash=?,
			expected_cash=?, counted_cash=?, difference=?, note=?
		WHERE id=? AND account_id=? AND status='open'
	`, by, at.Format(time.RFC3339), s.CashSales, s.CashIn, s.CashOut, s.CashExpenses, s.OwnerCash, s.DebtCash,
		s.Expected, counted, difference, note, s.ID, accID)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n != 1 {
		return errCashShiftRequired
	}
	return err
}

// Время берём после получения соединения: пока другое устройство меняло
// смену, могла наступить граница дня. Отсутствие смены не является ошибкой.
func currentCashShift(accID int) (*cashShiftView, cashDay, error) {
	tx, err := db.Begin()
	if err != nil {
		return nil, cashDay{}, err
	}
	defer tx.Rollback()
	d, err := advanceCashDay(tx, accID, time.Now())
	if err != nil {
		return nil, d, err
	}
	var s *cashShiftView
	if d.shiftID != 0 {
		s, err = readOpenShift(tx, accID, d.now.Format(time.RFC3339))
		if err != nil {
			return nil, d, err
		}
	}
	return s, d, tx.Commit()
}
