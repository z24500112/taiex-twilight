package jobs

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
)

// LendingCheckPurpose is the official job that reads 證交所's record of the
// securities lending trades (借券成交), a month at a time, into lending_lots.
// A stock without a trade on a day of lending_days had none (user,
// 2026-12-30). FinMind drops trades that are alike, 32 of 1,124 stocks' worth
// on 2024-06-18, so its figures are not used.
const LendingCheckPurpose = "lending-check"

const lendingCheckFirst = "2021-08-02"

const lendingCheckSource = "twse_lending"

// lendingTrades reads a range of days; tests replace it.
var lendingTrades = func(ctx context.Context, o *provider.Official, from, to time.Time) (map[string]provider.LendingDay, error) {
	return o.Lending(ctx, from, to)
}

// scheduleLendingCheck queues the months since the site's first day once, and
// after each finished post-close the last ten days; a day whose trades are not
// published yet is asked about again an hour later.
func (w *Worker) scheduleLendingCheck(ctx context.Context) error {
	var last *time.Time
	var queued, covered bool
	if err := w.S.DB.QueryRow(ctx, `SELECT d.day,EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1),
 EXISTS(SELECT 1 FROM jobs WHERE kind='official' AND params->>'purpose'=$1 AND (params->>'end')::date>=d.day AND (state NOT IN ('completed','completed_with_errors') OR updated_at>now()-interval '1 hour'))
 OR EXISTS(SELECT 1 FROM lending_days l WHERE l.date=d.day)
 FROM (SELECT max(day) AS day FROM postclose_days WHERE finished_at IS NOT NULL) d`, LendingCheckPurpose).Scan(&last, &queued, &covered); err != nil || last == nil || covered {
		return err
	}
	start, end := lendingCheckFirst, last.Format(time.DateOnly)
	if queued {
		start = last.AddDate(0, 0, -10).Format(time.DateOnly)
	}
	_, err := w.S.Queue(ctx, "official", Params{Purpose: LendingCheckPurpose, Start: start, End: end}, nil)
	return err
}

func (w *Worker) lendingCheckStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("借券成交核對必須指定起訖日期")
		}
		return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			// A month a request, the first and the last cut to the range.
			if _, err := tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date) SELECT $3,'lending',GREATEST(m::date,$1::date),LEAST((m+interval '1 month')::date-1,$2::date)
 FROM generate_series(date_trunc('month',$1::date),$2::date,interval '1 month') m ON CONFLICT DO NOTHING`, j.Params.Start, j.Params.End, j.ID); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='讀取證交所的借券成交明細' WHERE id=$1 AND state='running'`, j.ID)
			return err
		})
	}
	var id int64
	var start, end string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,start_date::text,end_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date DESC,id LIMIT 1`, j.ID).Scan(&id, &start, &end, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "借券成交明細 · "+start+"～"+end)
	from, err := time.Parse(time.DateOnly, start)
	if err != nil {
		return err
	}
	to, err := time.Parse(time.DateOnly, end)
	if err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 60 * time.Second
	days, err := lendingTrades(ctx, official, from, to)
	trades := 0
	if err == nil {
		trades, err = w.saveLending(ctx, days)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, "", "lending", start, end, "failed", 0, err.Error(), lendingCheckSource)
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	return w.itemSourceResult(ctx, j, id, "", "lending", start, end, "fetched", trades, fmt.Sprintf("%d 天共 %d 筆借券成交，筆數與張數和明細的合計相符", len(days), trades), lendingCheckSource)
}

func (w *Worker) saveLending(ctx context.Context, days map[string]provider.LendingDay) (trades int, err error) {
	err = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		for date, day := range days {
			symbols, lots := make([]string, 0, len(day.BySymbol)), make([]int64, 0, len(day.BySymbol))
			for symbol, n := range day.BySymbol {
				symbols, lots = append(symbols, symbol), append(lots, n)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO lending_days(date,trades,lots) VALUES($1::date,$2,$3) ON CONFLICT(date) DO UPDATE SET trades=excluded.trades,lots=excluded.lots,checked_at=now()`, date, day.Trades, day.Lots); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM lending_lots WHERE date=$1::date`, date); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO lending_lots(symbol,date,lots) SELECT s,$1::date,n FROM unnest($2::text[],$3::bigint[]) t(s,n)`, date, symbols, lots); err != nil {
				return err
			}
			trades += day.Trades
		}
		return nil
	})
	return
}
