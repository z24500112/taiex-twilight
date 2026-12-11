package jobs

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// Listed common shares and ETFs use lots in the FinMind tape and shares in
// our bars (ETFs checked on 2026-12-08: 0050, 00937B, 006201 and 00930 match
// the official minute file to the share, minute by minute, times 1,000).
// Keep the source's regular session separate from its fixed-price after-hours match.
func listedRegularTicks(rows []map[string]any, symbol, day string) (store.MinuteTicks, error) {
	minutes := map[string]int64{}
	for _, r := range rows {
		if provider.S(r, "stock_id") != symbol || provider.S(r, "date") != day {
			return nil, fmt.Errorf("個股逐筆代號或日期不符")
		}
		at, err := time.Parse("15:04:05", provider.S(r, "Time"))
		if err != nil {
			return nil, fmt.Errorf("個股逐筆時間格式不符")
		}
		hm := at.Format("1504")
		if hm == "1430" {
			continue
		}
		// A volatile closing call auction may be extended to 13:33, and the
		// official minute file then closes at 13:33 too.
		if hm < "0900" || hm > "1333" {
			return nil, fmt.Errorf("個股逐筆超出一般交易時段")
		}
		lots, err := strconv.ParseInt(provider.S(r, "volume"), 10, 64)
		if err != nil || lots <= 0 || lots > 1e9 {
			return nil, fmt.Errorf("個股逐筆張數格式不符")
		}
		minutes[strings.ReplaceAll(day, "-", "")+hm] += lots * 1000
	}
	if len(minutes) == 0 {
		return nil, nil
	}
	return store.MinuteTicks{store.TickSlice{TradingDay: day, Session: "regular"}: minutes}, nil
}

func (w *Worker) stockRetryTicks(ctx context.Context, c *provider.Client, it downloadItem) (store.MinuteTicks, error) {
	var eligible bool
	// A day the kept evidence already certifies to the close (see
	// checkMinuteEvidence) needs no second tape.
	err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM instruments i JOIN prices p ON p.symbol=i.symbol
 WHERE i.symbol=$1 AND i.kind IN ('stock','etf') AND p.date=$2 AND p.market IN ('twse','tpex'))
 AND NOT COALESCE(stock_continuous_verified_until($1,$2::date)>=($2::date+time '13:25') AT TIME ZONE 'Asia/Taipei',false)`, it.Symbol, it.Start).Scan(&eligible)
	if err != nil || !eligible {
		return nil, err
	}
	if err = w.waitProvider(ctx); err != nil {
		return nil, err
	}
	rows, err := c.Fetch(ctx, "TaiwanStockPriceTick", it.Symbol, it.Start, "")
	if err != nil {
		return nil, err
	}
	return listedRegularTicks(rows, it.Symbol, it.Start)
}

// The state of one stock's official minute file: whether it exists, whether
// the day's prices have arrived, whether the stock is a listed or OTC common
// share or ETF that traded (the tape's lots are only certain for those), and how
// many quiet minutes no evidence certifies yet: regular
// minutes without an official bar from the opening, or from the end that the
// intraday snapshots already certify, to the call auction.
const minuteEvidenceState = `WITH b AS (SELECT ($2::date+time '09:00') AT TIME ZONE 'Asia/Taipei' opens,($2::date+time '13:25') AT TIME ZONE 'Asia/Taipei' closes)
 SELECT EXISTS(SELECT 1 FROM official_minute_days d WHERE d.symbol=$1 AND d.date=$2::date AND d.row_count>0),
 EXISTS(SELECT 1 FROM prices p WHERE p.symbol=$1 AND p.date=$2::date),
 EXISTS(SELECT 1 FROM instruments i JOIN prices p ON p.symbol=i.symbol WHERE i.symbol=$1 AND i.kind IN ('stock','etf') AND p.date=$2::date AND p.market IN ('twse','tpex') AND p.volume>0),
 (SELECT count(*) FROM b,generate_series(COALESCE(stock_continuous_verified_until($1,$2::date),b.opens),b.closes-interval '1 minute',interval '1 minute') m
  WHERE NOT EXISTS(SELECT 1 FROM official_minutes o WHERE o.symbol=$1 AND o.date=$2::date AND o.session='regular' AND o.minute=m))`

// checkMinuteEvidence certifies the quiet minutes of a saved official minute
// file. A minute without a bar is unknown until the snapshots' cumulative
// volume or an exchange tape shows that nothing traded in it; until then the
// 5/15-minute candles holding it are marked missing and lose their volume
// (realtime.Bar.unobservedMinutes). It fetches the FinMind tape only when such
// minutes remain, keeps it in finmind_minute_ticks, and records the outcome.
// A provider error is returned unrecorded so that the caller can retry it.
func (w *Worker) checkMinuteEvidence(ctx context.Context, c *provider.Client, symbol, day string) (string, error) {
	var official, priced, eligible bool
	var quiet int
	if err := w.S.DB.QueryRow(ctx, minuteEvidenceState, symbol, day).Scan(&official, &priced, &eligible, &quiet); err != nil {
		return "", err
	}
	switch {
	case !official:
		return "", nil
	case !priced:
		// The official minute file comes out before the day's prices: look
		// again within the evening, not a day later.
		return w.recordMinuteEvidence(ctx, symbol, day, "waiting_prices", "等待當日行情後再核對空白分鐘", 30*time.Minute)
	case !eligible:
		return w.recordMinuteEvidence(ctx, symbol, day, "not_applicable", "非上市櫃普通股或 ETF，或當日無成交，不以逐筆資料核對", 0)
	case quiet == 0:
		return w.recordMinuteEvidence(ctx, symbol, day, "not_needed", "空白分鐘均已核對或當日沒有空白分鐘", 0)
	}
	if err := w.waitProvider(ctx); err != nil {
		return "", err
	}
	rows, err := c.Fetch(ctx, "TaiwanStockPriceTick", symbol, day, "")
	if err != nil {
		return "", err
	}
	ticks, err := listedRegularTicks(rows, symbol, day)
	if err != nil {
		return w.recordMinuteEvidence(ctx, symbol, day, "invalid", err.Error(), 7*24*time.Hour)
	}
	if len(ticks) == 0 {
		return w.recordMinuteEvidence(ctx, symbol, day, "empty", "逐筆資料沒有一般時段成交，保留空白分鐘待核對", 7*24*time.Hour)
	}
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	if err = store.SaveMinuteTicks(ctx, tx, symbol, day, ticks); err != nil {
		return "", err
	}
	if err = tx.Commit(ctx); err != nil {
		return "", err
	}
	if err = w.S.DB.QueryRow(ctx, minuteEvidenceState, symbol, day).Scan(&official, &priced, &eligible, &quiet); err != nil {
		return "", err
	}
	if quiet == 0 {
		return w.recordMinuteEvidence(ctx, symbol, day, "verified", fmt.Sprintf("逐筆成交已核對空白分鐘無成交（%d 分鐘有成交）", len(ticks[store.TickSlice{TradingDay: day, Session: "regular"}])), 0)
	}
	// A tape that disagrees with the minute file certifies nothing; FinMind
	// may revise either, so look again in a week.
	return w.recordMinuteEvidence(ctx, symbol, day, "mismatch", "逐筆成交與官方分鐘量不符，保留空白分鐘待核對", 7*24*time.Hour)
}

func (w *Worker) recordMinuteEvidence(ctx context.Context, symbol, day, status, message string, again time.Duration) (string, error) {
	var next *time.Time
	if again > 0 {
		at := time.Now().Add(again)
		next = &at
	}
	_, err := w.S.DB.Exec(ctx, `INSERT INTO minute_evidence_checks(symbol,date,status,message,checked_at,next_check) VALUES($1,$2,$3,$4,now(),$5)
 ON CONFLICT(symbol,date) DO UPDATE SET status=excluded.status,message=excluded.message,checked_at=excluded.checked_at,next_check=excluded.next_check`, symbol, day, status, message, next)
	return status, err
}

// minuteEvidenceFailed reports whether a failed check should stop the current
// pass: the hourly budget, a source cooldown and missing credentials apply to
// every later stock too. Other failures are recorded for a retry tomorrow.
func (w *Worker) minuteEvidenceFailed(ctx context.Context, symbol, day string, err error) bool {
	var pe *provider.Error
	if errors.As(err, &pe) {
		if pe.Kind == "quota" {
			provider.BlockBudget(ctx, w.S, pe.RetryAfter)
		}
		if pe.Kind == "quota" || pe.QuotaWait() || pe.Kind == "auth" || pe.Kind == "disabled" || pe.Kind == "profile_required" {
			return true
		}
	}
	if ctx.Err() != nil {
		return true
	}
	log.Printf("minute tape evidence %s %s: %v", symbol, day, err)
	w.recordMinuteEvidence(ctx, symbol, day, "source_error", err.Error(), 24*time.Hour)
	return false
}

// runMinuteEvidence checks the official minute files that no download has
// checked yet, newest first: files saved before the check existed, files
// downloaded again since, and those whose tape was missing, failed or
// disagreed when last fetched. A download checks its own file at once; a file
// of today waits for the day's prices.
func (w *Worker) runMinuteEvidence(ctx context.Context) {
	for ctx.Err() == nil {
		n, err := w.sweepMinuteEvidence(ctx)
		if err != nil && ctx.Err() == nil {
			log.Printf("minute evidence: %v", err)
		}
		wait := 10 * time.Minute
		if err == nil && n > 0 {
			wait = 5 * time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (w *Worker) sweepMinuteEvidence(ctx context.Context) (int, error) {
	rows, err := w.S.DB.Query(ctx, `SELECT d.symbol,d.date::text FROM official_minute_days d
 WHERE d.row_count>0 AND (d.date<(now() AT TIME ZONE 'Asia/Taipei')::date OR EXISTS(SELECT 1 FROM prices p WHERE p.symbol=d.symbol AND p.date=d.date))
 AND NOT EXISTS(SELECT 1 FROM minute_evidence_checks c WHERE c.symbol=d.symbol AND c.date=d.date
  AND c.checked_at>=d.fetched_at AND (c.next_check IS NULL OR c.next_check>now()))
 ORDER BY d.date DESC,d.symbol LIMIT 100`)
	if err != nil {
		return 0, err
	}
	type pending struct{ symbol, day string }
	days := []pending{}
	for rows.Next() {
		var p pending
		if err = rows.Scan(&p.symbol, &p.day); err != nil {
			rows.Close()
			return 0, err
		}
		days = append(days, p)
	}
	rows.Close()
	if err = rows.Err(); err != nil || len(days) == 0 {
		return 0, err
	}
	c, _, err := w.client(ctx)
	if err != nil {
		return 0, err
	}
	for _, p := range days {
		if _, err = w.checkMinuteEvidence(ctx, c, p.symbol, p.day); err != nil && w.minuteEvidenceFailed(ctx, p.symbol, p.day, err) {
			return 0, err
		}
	}
	return len(days), nil
}
