package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// InsiderHistoryStart is the first month of the insider holdings backfill:
// the month the site's trading history starts.
const InsiderHistoryStart = "2021-08-31"

// insiderHistoryEnabled is the setting that lets the worker backfill every
// listed and OTC stock's monthly insider holdings, one month at a time.
const insiderHistoryEnabled = "insider-history-enabled"

// insiderHistoryMissing holds for a listed or OTC stock i that traded in
// the month ending on m.d and has no insider report of it yet. A month MOPS had
// no report of is not asked again, except last month: companies file it up to
// the 15th, so one not filed yet is asked again a day later. One that failed
// waits a day.
const insiderHistoryMissing = `i.kind='stock' AND i.market IN ('twse','tpex')
 AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date BETWEEN date_trunc('month',m.d)::date AND m.d)
 AND NOT EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='` + InsiderHoldingsDataset + `' AND r.symbol=i.symbol AND r.date=m.d)
 AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=i.symbol AND c.dataset='` + InsiderHoldingsDataset + `' AND c.start_date=m.d AND c.source='mops'
  AND (c.status='no_data' AND (m.d<(date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')-interval '1 day')::date OR c.checked_at>now()-interval '1 day')
   OR c.status='failed' AND c.checked_at>now()-interval '1 day'))`

// insiderHistoryMonths are the month ends from $2 to $3.
const insiderHistoryMonths = `(SELECT (date_trunc('month',g)+interval '1 month - 1 day')::date d
 FROM generate_series(date_trunc('month',$2::date),$3::date,interval '1 month') g) m`

// scheduleInsiderHistory queues the backfill of the newest month that still
// lacks reports, once the setting is on and no backfill job is active. Last
// month comes first: MOPS serves a company's report as soon as it is filed
// (by the 15th), while the exchanges' open data publishes the month around
// the 20th (2471 had filed November by 12-10; the 籌碼K線 app showed it).
func (w *Worker) scheduleInsiderHistory(ctx context.Context) error {
	var enabled, active bool
	if err := w.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT value='true'::jsonb FROM settings WHERE key=$1),false),
 EXISTS(SELECT 1 FROM jobs WHERE kind='mops-insiders' AND state NOT IN ('completed','completed_with_errors','failed','cancelled'))`,
		insiderHistoryEnabled).Scan(&enabled, &active); err != nil || !enabled || active {
		return err
	}
	if time.Since(w.insiderHistoryIdle) < 6*time.Hour {
		return nil
	}
	var month string
	err := w.S.DB.QueryRow(ctx, `SELECT m.d::text FROM `+insiderHistoryMonths+`
 WHERE $1::int=1 AND EXISTS(SELECT 1 FROM instruments i WHERE `+insiderHistoryMissing+`) ORDER BY m.d DESC LIMIT 1`,
		1, InsiderHistoryStart, store.TaipeiNow().AddDate(0, 0, -store.TaipeiNow().Day()).Format(time.DateOnly)).Scan(&month)
	if errors.Is(err, pgx.ErrNoRows) {
		w.insiderHistoryIdle = time.Now()
		return nil
	}
	if err != nil {
		return err
	}
	_, err = w.S.Queue(ctx, "mops-insiders", Params{Purpose: "insider-history", Start: month[:8] + "01", End: month}, nil)
	return err
}

// insiderHistoryPage reads one company's report of a month; tests replace it.
// insiderPageTries is how many unreadable MOPS pages one company-month may
// get before it fails.
const insiderPageTries = 5

var insiderHistoryPage = func(ctx context.Context, o *provider.Official, symbol string, year int, month time.Month) ([]byte, error) {
	return o.InsiderHistoryPage(ctx, symbol, year, month)
}

// QueueInsiderHistory queues a backfill job of the given stocks (all listed
// and OTC stocks when empty) from month to month (YYYY-MM).
func QueueInsiderHistory(ctx context.Context, s *store.Store, symbols []string, from, to string) (int64, error) {
	start, err := time.Parse("2006-01", from)
	if err != nil {
		return 0, fmt.Errorf("月份應為 YYYY-MM：%s", from)
	}
	end, err := time.Parse("2006-01", to)
	if err != nil || end.Before(start) {
		return 0, fmt.Errorf("月份應為 YYYY-MM 且不早於起始月：%s", to)
	}
	if symbols == nil {
		symbols = []string{}
	}
	return s.Queue(ctx, "mops-insiders", Params{Purpose: "insider-history", Start: start.Format(time.DateOnly),
		End: end.AddDate(0, 1, -1).Format(time.DateOnly), Symbols: symbols}, nil)
}

// mopsInsiderStep runs a backfill job of monthly insider holdings: each step
// reads one company's report of one month from MOPS, newest month first and
// the watchlists' stocks first. It waits while the post-close window runs, as
// it shares the exchange's request budget with the daily official data.
func (w *Worker) mopsInsiderStep(ctx context.Context, j job) error {
	if !j.Prepared {
		symbols := j.Params.Symbols
		if symbols == nil {
			symbols = []string{}
		}
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		if _, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1::bigint,i.symbol,$4::text,m.d,m.d FROM `+insiderHistoryMonths+` JOIN instruments i ON cardinality($5::text[])=0 OR i.symbol=ANY($5::text[])
 WHERE m.d<=$3::date AND `+insiderHistoryMissing+`
  AND NOT EXISTS(SELECT 1 FROM job_items x JOIN jobs o ON o.id=x.job_id WHERE o.kind='mops-insiders' AND o.id<>$1
   AND x.dataset=$4 AND x.symbol=i.symbol AND x.start_date=m.d AND x.state IN ('pending','running'))
 ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End, InsiderHoldingsDataset, symbols); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),
			state='queued',message='公開資訊觀測站董監事持股：回補歷史月份' WHERE id=$1 AND state='running'`, j.ID); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var busy bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())`).Scan(&busy); err != nil {
		return err
	}
	if busy {
		_, err := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '5 minutes',message='盤後收檔期間暫停，稍後續抓董監事持股',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID)
		return err
	}
	var id int64
	var symbol, date, market string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT x.id,x.symbol,x.start_date::text,x.attempts,i.market FROM job_items x JOIN instruments i ON i.symbol=x.symbol
 WHERE x.job_id=$1 AND x.state IN `+sequentialItemStates+`
 ORDER BY x.start_date DESC,EXISTS(SELECT 1 FROM watchlists l WHERE l.symbol=x.symbol) DESC,x.symbol LIMIT 1`, j.ID).Scan(&id, &symbol, &date, &attempts, &market)
	if errors.Is(err, pgx.ErrNoRows) {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(2 * time.Second):
	}
	var running bool
	if err = w.S.DB.QueryRow(ctx, "SELECT state='running' FROM jobs WHERE id=$1", j.ID).Scan(&running); err != nil || !running {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	var stored bool
	if err = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3)`,
		InsiderHoldingsDataset, symbol, date).Scan(&stored); err != nil {
		return err
	}
	if stored {
		return w.itemSourceResult(ctx, j, id, symbol, InsiderHoldingsDataset, date, date, "fetched", 0, "已由其他匯入保存", "mops")
	}
	month, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, fmt.Sprintf("公開資訊觀測站董監事持股 · %s %s", symbol, date[:7]))
	page, err := insiderHistoryPage(ctx, provider.NewOfficialWithStore(w.S), symbol, month.Year(), month.Month())
	var rows []provider.InsiderHolding
	if err == nil {
		rows, err = provider.ParseInsiderHistory(page, symbol, date)
	}
	if errors.Is(err, provider.ErrNoInsiderReport) {
		message := "觀測站查無該月董監事持股申報"
		if errors.Is(err, provider.ErrInsiderDelisted) {
			message = "觀測站不提供已下市（櫃）公司的董監事持股歷史"
		}
		return w.itemSourceResult(ctx, j, id, symbol, InsiderHoldingsDataset, date, date, "no_data", 0, message, "mops")
	}
	var cooldown *store.SourceCooldownError
	if errors.As(err, &cooldown) || err != nil && page != nil {
		// The exchange asked to wait (the item is not counted as tried), or
		// MOPS answered with a page of neither kind, as it does when queried
		// too often: the job waits. A company whose page stays unreadable
		// fails on its fifth try, so that one page cannot hold the job.
		delay := 10 * time.Minute
		if cooldown != nil {
			delay = max(cooldown.RetryAfter, time.Minute)
			w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending',attempts=attempts-1 WHERE id=$1", id)
		} else if attempts >= insiderPageTries-1 {
			return w.itemSourceResult(ctx, j, id, symbol, InsiderHoldingsDataset, date, date, "failed", 0,
				fmt.Sprintf("觀測站連續 %d 次回覆無法辨識的頁面：%v", insiderPageTries, err), "mops")
		} else {
			w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		}
		_, saveErr := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+$2*interval '1 second',message=$3,lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`,
			j.ID, delay.Seconds(), "觀測站要求暫緩："+err.Error())
		return saveErr
	}
	if err == nil {
		err = saveInsiderHistory(ctx, w.S, symbol, market, date, rows)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, symbol, InsiderHoldingsDataset, date, date, "failed", 0, err.Error(), "mops")
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	return w.itemSourceResult(ctx, j, id, symbol, InsiderHoldingsDataset, date, date, "fetched", len(rows), "觀測站董監事持股已保存", "mops")
}

// saveInsiderHistory stores a past month's report as the exchanges' open data
// would have, except that MOPS gives no report date: it is taken as the 20th
// of the next month, the deadline of the filing, and marked as estimated. A
// month the open data has stored is kept as it is.
func saveInsiderHistory(ctx context.Context, s *store.Store, symbol, market, monthEnd string, rows []provider.InsiderHolding) error {
	end, err := time.Parse(time.DateOnly, monthEnd)
	if err != nil {
		return err
	}
	published := time.Date(end.Year(), end.Month()+1, 20, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
	if today := store.TaipeiNow().Format(time.DateOnly); published > today {
		published = today
	}
	lines := make([]insiderLine, len(rows))
	for i, row := range rows {
		lines[i] = insiderLine{row.Title, row.Name, row.Shares, row.Related}
	}
	payload, err := json.Marshal(map[string]any{"stock_id": symbol, "market": market, "month": monthEnd[:7],
		"published_on": published, "published_estimated": true, "held": provider.InsiderHeld(rows), "lines": lines,
		"source": fmt.Sprintf("%s?co_id=%s&year=%d&month=%02d", provider.InsiderHistoryURL, symbol, end.Year()-1911, int(end.Month()))})
	if err != nil {
		return err
	}
	revision, err := s.Revision(ctx)
	if err != nil {
		return err
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,'holdings',$4,$5)
 ON CONFLICT (dataset,symbol,date,record_key) DO NOTHING`, InsiderHoldingsDataset, symbol, monthEnd, payload, revision)
	return err
}
