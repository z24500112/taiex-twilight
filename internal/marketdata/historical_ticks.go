package marketdata

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/provider"
	"twstock/internal/store"
)

// A historical response covers a physical day. Assign its outright trades to
// exchange sessions before comparing them with official near-contract bars.
func historicalTXMinutes(rows []map[string]any, physical string, c Calendar) (store.MinuteTicks, error) {
	series := store.MinuteTicks{}
	slots := map[string]physicalSession{}
	for _, row := range rows {
		stampText := provider.S(row, "date")
		if provider.S(row, "futures_id") != "TX" || !strings.HasPrefix(stampText, physical+" ") {
			return nil, fmt.Errorf("歷史逐筆商品或日期不符")
		}
		month := provider.S(row, "contract_date")
		if near, far, spread := strings.Cut(month, "/"); spread && monthPattern.MatchString(near) && monthPattern.MatchString(far) {
			continue
		}
		at, err := time.ParseInLocation("2006-01-02 15:04:05", stampText, Taipei)
		if err != nil || !monthPattern.MatchString(month) {
			return nil, fmt.Errorf("歷史逐筆時間或月份格式不符")
		}
		minute := at.Format("200601021504")
		slot, known := slots[minute]
		if !known {
			at = at.Truncate(time.Minute)
			day, session, _, _, ok := c.Session(at, "TX")
			if !ok {
				return nil, fmt.Errorf("歷史逐筆超出交易時段 %s", stampText)
			}
			slot = physicalSession{day, session}
			slots[minute] = slot
		}
		v, err := strconv.ParseInt(provider.S(row, "volume"), 10, 64)
		if err != nil || v <= 0 || v > 1e9 {
			return nil, fmt.Errorf("歷史逐筆成交口數格式不符")
		}
		k := store.TickSlice{Contract: month, TradingDay: slot.day, Session: slot.session}
		if series[k] == nil {
			series[k] = map[string]int64{}
		}
		series[k][minute] += v
	}
	for _, minutes := range series {
		for key, volume := range minutes {
			if volume%2 != 0 {
				return nil, fmt.Errorf("歷史逐筆雙邊口數無法換算")
			}
			minutes[key] = volume / 2
		}
	}
	return series, nil
}

func (w *Worker) refreshHistoricalTX(ctx context.Context, t Task, c Calendar) (bool, error) {
	// The exchange can roll a weekend night into its next trading-day file
	// before the local 30-day cutoff moves. Check actual archived sessions.
	now := store.TaipeiNow()
	full := t
	full.Through = ""
	parts := futuresSessions(full, c)
	if len(parts) == 0 {
		return false, nil
	}
	days, sessions := []string{}, []string{}
	for _, part := range parts {
		if now.Before(stamp(part.day, "16:40")) {
			return false, nil
		}
		days = append(days, part.day)
		sessions = append(sessions, part.session)
	}
	var needed bool
	err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM unnest($2::text[],$3::text[]) p(day,sess)
 WHERE NOT EXISTS(SELECT 1 FROM tx_tick_sessions a WHERE a.trading_date=p.day::date AND a.session=p.sess))
 AND NOT EXISTS(SELECT 1 FROM finmind_minute_ticks WHERE symbol='TX' AND physical_date=$1 AND fetched_at>now()-interval '12 hours')`, t.Start, days, sessions).Scan(&needed)
	if err != nil || !needed {
		return false, err
	}
	client, err := w.client(ctx, false)
	if err != nil {
		return false, err
	}
	rows, err := client.Fetch(ctx, "TaiwanFuturesTick", "TX", t.Start, "")
	if err != nil || len(rows) == 0 {
		return false, err
	}
	series, err := historicalTXMinutes(rows, t.Start, c)
	if err != nil {
		return false, err
	}
	err = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		var id int64
		if err := tx.QueryRow(ctx, `SELECT id FROM job_items WHERE id=$1 AND execution_id=$2 AND state='running' AND lease_until>now() FOR UPDATE`, t.ID, t.Execution).Scan(&id); err != nil {
			return err
		}
		return store.SaveMinuteTicks(ctx, tx, "TX", t.Start, series)
	})
	return err == nil, err
}
