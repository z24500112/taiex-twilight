package marketdata

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"twstock/internal/provider"
)

// Reclassify stored evidence after a calendar revision, without redownloading
// market history. Caller excludes import workers until every source batch commits.
// Original raw responses remain intact; changed bars receive new revisions.
func (w *Worker) rebuildCalendarHistory(ctx context.Context, c Calendar) error {
	rows, err := w.S.DB.Query(ctx, `SELECT dataset,query_date::text FROM market_raw WHERE dataset IN ('TX:future_daily','TX:future_minute') ORDER BY fetched_at,query_date`)
	if err != nil {
		return err
	}
	tasks := []Task{}
	for rows.Next() {
		var ds, date string
		if err = rows.Scan(&ds, &date); err != nil {
			rows.Close()
			return err
		}
		tasks = append(tasks, Task{Product: "TX", Dataset: strings.TrimPrefix(ds, "TX:"), Start: date, End: date})
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, task := range tasks {
		var payload []byte
		if err = w.S.DB.QueryRow(ctx, `SELECT payload FROM market_raw WHERE dataset=$1 AND query_date=$2`, "TX:"+task.Dataset, task.Start).Scan(&payload); err != nil {
			return err
		}
		var raw []map[string]any
		if err = json.Unmarshal(payload, &raw); err != nil {
			return err
		}
		for _, r := range raw {
			if date := provider.S(r, "date"); date > task.End && len(date) == 10 {
				task.End = date
			}
		}
		bars, _ := Normalize(task, raw, c)
		if len(bars) == 0 {
			return fmt.Errorf("日曆修訂後無法整理既存行情：%s %s", task.Dataset, task.Start)
		}
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		_, err = persistNormalized(ctx, tx, task, bars, c)
		if err != nil {
			tx.Rollback(ctx)
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
	}
	return w.retireClosedCalendarTasks(ctx)
}

func (w *Worker) retireClosedCalendarTasks(ctx context.Context) error {
	// Earlier annual weekday assumptions may have scheduled an index query on a
	// later-confirmed typhoon holiday. Retire only those exact closed-day items;
	// a future's physical closed date can still contain the prior night's hours.
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `UPDATE market_completeness m SET state='closed',message='交易日曆確認休市，無須行情資料',rows=0,checked_at=now() FROM market_calendar c WHERE m.query_date=c.date AND NOT c.is_open AND (m.dataset IN ('index_daily','future_daily','taiex_minute','tpex_minute','taiex_activity') OR m.dataset='future_minute' AND EXISTS(SELECT 1 FROM market_calendar p WHERE p.date=c.date-1 AND (NOT p.is_open OR NOT p.night_open)))`)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE job_items i SET state='completed',message='交易日曆確認休市，無須行情資料',lease_until=NULL,finished_at=now() FROM jobs j,market_calendar c WHERE i.job_id=j.id AND j.kind='market_data' AND i.start_date=i.end_date AND i.start_date=c.date AND NOT c.is_open AND (i.dataset IN ('index_daily','future_daily','taiex_minute','tpex_minute','taiex_activity') OR i.dataset='future_minute' AND EXISTS(SELECT 1 FROM market_calendar p WHERE p.date=c.date-1 AND (NOT p.is_open OR NOT p.night_open))) AND i.state<>'completed'`)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
