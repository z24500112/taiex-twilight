package marketdata

import (
	"context"
	"fmt"
	"time"
	"twstock/internal/provider"
)

// The provider publishes an explicit trading-date calendar. Fill both open and
// closed days inside its covered range, including exceptional typhoon closures.
// An absent price row is never used as calendar evidence.
func historicalCalendar(rows []map[string]any, now time.Time) (Calendar, time.Time, time.Time, error) {
	c := Calendar{}
	var first, last time.Time
	for _, r := range rows {
		d := Day(provider.S(r, "date"))
		if d.IsZero() || d.After(now) {
			return nil, first, last, fmt.Errorf("交易日曆含無效日期")
		}
		c[d.Format("2006-01-02")] = true
		if first.IsZero() || d.Before(first) {
			first = d
		}
		if d.After(last) {
			last = d
		}
	}
	if first.IsZero() {
		return nil, first, last, fmt.Errorf("交易日曆沒有資料")
	}
	for d := first; !d.After(last); d = d.AddDate(0, 0, 1) {
		key := d.Format("2006-01-02")
		if !c[key] {
			c[key] = false
		}
	}
	return c, first, last, nil
}

func (w *Worker) syncCalendar(ctx context.Context, now time.Time) error {
	w.calendarMu.Lock()
	defer w.calendarMu.Unlock()
	var recent bool
	w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_collector_status WHERE id='calendar-v2' AND updated_at>now()-interval '6 hours')`).Scan(&recent)
	if recent {
		return nil
	}
	client, e := w.client(ctx, false)
	if e != nil {
		return e
	}
	rows, e := client.Fetch(ctx, "TaiwanStockTradingDate", "", now.AddDate(-7, 0, 0).Format("2006-01-02"), now.Format("2006-01-02"))
	if e != nil {
		return e
	}
	if len(rows) < 1000 {
		return fmt.Errorf("交易日曆回應不完整")
	}
	history, first, last, e := historicalCalendar(rows, now)
	if e != nil {
		return e
	}
	if first.After(now.AddDate(-6, 0, 0)) || last.Before(now.AddDate(0, 0, -25)) {
		return fmt.Errorf("交易日曆涵蓋範圍不足")
	}
	holidays, e := provider.NewOfficialWithStore(w.S).Holidays(ctx)
	if e != nil {
		return e
	}
	if len(holidays) < 5 {
		return fmt.Errorf("官方休市日曆回應不完整")
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	// Published domestic market holiday calendar. Historical actual-session
	// evidence takes priority over recurring weekday assumptions.
	years := map[int]bool{}
	for _, h := range holidays {
		years[Day(h.Date).Year()] = true
	}
	for y := range years {
		for d := time.Date(y, 1, 1, 0, 0, 0, 0, Taipei); d.Year() == y; d = d.AddDate(0, 0, 1) {
			open := d.Weekday() != time.Saturday && d.Weekday() != time.Sunday
			_, e = tx.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES($1,$2,'國內市場年度休市表＋臺指期交易規則') ON CONFLICT(date) DO NOTHING`, d.Format("2006-01-02"), open)
			if e != nil {
				return e
			}
		}
	}
	for _, h := range holidays {
		// The final pre-Lunar-New-Year trading day DOES have a night session;
		// its trade date is the first business day after the holiday.
		_, e = tx.Exec(ctx, `INSERT INTO market_calendar(date,is_open,night_open,source) VALUES($1,$2,true,$3) ON CONFLICT(date) DO UPDATE SET is_open=excluded.is_open,night_open=true,source=excluded.source,updated_at=now()`, h.Date, h.Open, "國內市場休市表："+h.Description)
		if e != nil {
			return e
		}
	}
	changed := false
	for d, open := range history {
		result, err := tx.Exec(ctx, `INSERT INTO market_calendar(date,is_open,night_open,source) VALUES($1,$2,true,'歷史交易日曆') ON CONFLICT(date) DO UPDATE SET is_open=excluded.is_open,night_open=true,source=excluded.source,updated_at=now() WHERE market_calendar.is_open<>excluded.is_open OR NOT market_calendar.night_open`, d, open)
		e = err
		if e != nil {
			return e
		}
		changed = changed || result.RowsAffected() > 0
	}
	_, e = tx.Exec(ctx, `UPDATE market_calendar SET is_open=false,source='已確認市場休市' WHERE date IN(SELECT date FROM market_holidays) OR date IN(SELECT date FROM calendar WHERE market='all' AND NOT is_open)`)
	if e != nil {
		return e
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	var repaired bool
	if e = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_collector_status WHERE id='calendar-rebuilt-v2')`).Scan(&repaired); e != nil {
		return e
	}
	if changed || !repaired {
		c, err := (Repository{w.S}).Calendar(ctx)
		if err != nil {
			return err
		}
		if err = w.rebuildCalendarHistory(ctx, c); err != nil {
			return err
		}
	}
	_, e = w.S.DB.Exec(ctx, `INSERT INTO market_collector_status(id,message) VALUES('calendar-v2','交易日曆已同步'),('calendar-rebuilt-v2','歷史行情交易日已依日曆核對') ON CONFLICT(id) DO UPDATE SET updated_at=now(),message=excluded.message`)
	return e
}
