package store

import (
	"context"
	"encoding/json"
	"time"
)

// AuditStockSessions checks every listed and OTC stock and ETF after the
// session, not only the tracked ones DiscoverRecoveryGaps covers: an hourly
// request limit during the session leaves the same minutes unsampled for the
// whole market. A gap is any part of 09:00–13:25 without a sampled minute of
// known volume, so the start and end of the session, a whole unsampled day of
// a stock that traded, and minutes whose volume the snapshots could not
// split count too. A stock traded when its daily volume is positive, or,
// before the daily prices arrive, when the snapshots saw volume; the
// collector samples every listed stock, traded or not. Each gap becomes an intraday_recovery row that the minute
// corrections fill from TaiwanStockKBar. A day is audited once after 15:10,
// when the collector has stopped writing the session, and once more after
// its daily prices arrive, which name the stocks that traded without a
// single sample. Days before the first audit are left as they were.
func (s *Store) AuditStockSessions(ctx context.Context, now time.Time) error {
	taipei := TaipeiNow().Location()
	now = now.In(taipei)
	today := now.Format("2006-01-02")
	var since string
	if e := s.DB.QueryRow(ctx, `INSERT INTO settings(key,value) VALUES('stock-session-audit:since',jsonb_build_object('date',$1::text))
 ON CONFLICT(key) DO UPDATE SET key=settings.key RETURNING value->>'date'`, today).Scan(&since); e != nil {
		return e
	}
	start, e := time.ParseInLocation("2006-01-02", since, taipei)
	if e != nil {
		return e
	}
	if week := now.AddDate(0, 0, -7); start.Before(week) {
		start = week
	}
	for day := start; day.Format("2006-01-02") <= today; day = day.AddDate(0, 0, 1) {
		date := day.Format("2006-01-02")
		if date == today && now.Hour()*60+now.Minute() < 15*60+10 {
			break
		}
		if e := s.auditStockSession(ctx, date, now); e != nil {
			return e
		}
	}
	return nil
}

func (s *Store) auditStockSession(ctx context.Context, date string, now time.Time) error {
	var open, priced bool
	if e := s.DB.QueryRow(ctx, `SELECT NOT (EXISTS(SELECT 1 FROM market_holidays WHERE date=$1::date)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND market='all' AND NOT is_open)
 OR (EXTRACT(ISODOW FROM $1::date)>=6 AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND is_open))),
 (SELECT count(*) FROM prices WHERE date=$1::date)>=1000`, date).Scan(&open, &priced); e != nil || !open {
		return e
	}
	key := "stock-session-audit:" + date
	var done json.RawMessage
	if e := s.DB.QueryRow(ctx, `SELECT value FROM settings WHERE key=$1`, key).Scan(&done); e == nil {
		var state struct{ Priced bool }
		if json.Unmarshal(done, &state) == nil && (state.Priced || !priced) {
			return nil
		}
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `WITH bounds AS (
 SELECT ($1::date+time '09:00') AT TIME ZONE 'Asia/Taipei' opens,($1::date+time '13:25') AT TIME ZONE 'Asia/Taipei' closes
 ), traded AS (
 SELECT i.symbol FROM instruments i WHERE i.kind IN ('stock','etf') AND i.market IN ('twse','tpex')
 AND COALESCE((SELECT p.volume>0 FROM prices p WHERE p.symbol=i.symbol AND p.date=$1::date),
 EXISTS(SELECT 1 FROM sampled_minutes m WHERE m.date=$1::date AND m.symbol=i.symbol AND m.last_total>0))
 ), known AS (
 SELECT t.symbol,m.minute FROM traded t JOIN sampled_minutes m ON m.date=$1::date AND m.symbol=t.symbol AND m.session='regular' AND m.volume IS NOT NULL, bounds b
 WHERE m.minute>=b.opens AND m.minute<b.closes
 UNION ALL SELECT t.symbol,b.opens-interval '1 minute' FROM traded t,bounds b
 UNION ALL SELECT t.symbol,b.closes FROM traded t,bounds b
 ), gaps AS (
 SELECT symbol,minute+interval '1 minute' gap_start,lead(minute) OVER(PARTITION BY symbol ORDER BY minute) gap_end FROM known
 ) INSERT INTO intraday_recovery(kind,symbol,contract,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 SELECT 'stock',symbol,'','regular',$1::date,$1::date,'TaiwanStockKBar',gap_start,gap_end,($1::date+time '16:00') AT TIME ZONE 'Asia/Taipei'
 FROM gaps WHERE gap_end>gap_start
 ON CONFLICT(kind,symbol,contract,session,trading_date,gap_start) DO UPDATE SET gap_end=greatest(intraday_recovery.gap_end,excluded.gap_end)
 WHERE excluded.gap_end>intraday_recovery.gap_end`, date); e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, `INSERT INTO settings(key,value) VALUES($1,jsonb_build_object('priced',$2::boolean,'audited_at',$3::timestamptz))
 ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, priced, now); e != nil {
		return e
	}
	return tx.Commit(ctx)
}
