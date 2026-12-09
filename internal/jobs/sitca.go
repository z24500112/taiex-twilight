package jobs

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// sitcaEarliest is the first quarter the fund holdings report offers.
const sitcaEarliest = "202112"

// SITCAHoldingsKind is the job that imports one quarter of the funds'
// holdings report, one fund company an item.
const SITCAHoldingsKind = "sitca-holdings"

// SITCAHoldingsDataset names the report's items in the job.
const SITCAHoldingsDataset = "SITCAFundHoldings"

// sitcaPause spaces the report's queries; tests shorten it.
var sitcaPause = 3 * time.Second

// sitcaReport is the funds' quarterly holdings report as served.
type sitcaReport interface {
	Offered() (quarters, companies []string)
	CompanyName(company string) string
	Holdings(ctx context.Context, quarter, company string) ([]provider.SITCAHolding, error)
}

// openSITCA reads the report page; tests replace it.
var openSITCA = func(ctx context.Context, o *provider.Official) (sitcaReport, error) { return o.OpenSITCA(ctx) }

// scheduleSITCAHoldings keeps the funds' quarterly holdings report imported.
// Once a day it reads the quarters and fund companies the report lists, so a
// new quarter is added when it is published. While no import job is active it
// queues one for the newest quarter that still has companies due.
func (w *Worker) scheduleSITCAHoldings(ctx context.Context) error {
	var discover, active bool
	if err := w.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT (value->>'at')::timestamptz<now()-interval '1 day' FROM settings WHERE key='sitca-holdings-discovered'),true),
 EXISTS(SELECT 1 FROM jobs WHERE kind=$1 AND state NOT IN ('completed','completed_with_errors','failed','cancelled'))`, SITCAHoldingsKind).Scan(&discover, &active); err != nil || active {
		return err
	}
	if discover {
		session, err := openSITCA(ctx, provider.NewOfficialWithStore(w.S))
		if err != nil {
			return err
		}
		quarters, companies := session.Offered()
		batch := &pgx.Batch{}
		for _, quarter := range quarters {
			end, err := sitcaQuarterEnd(quarter)
			if err != nil || quarter < sitcaEarliest {
				continue
			}
			for _, company := range companies {
				batch.Queue(`INSERT INTO sitca_imports(quarter_end,company) VALUES($1,$2) ON CONFLICT DO NOTHING`, end, company)
			}
		}
		batch.Queue(`INSERT INTO settings(key,value) VALUES('sitca-holdings-discovered',jsonb_build_object('at',now())) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`)
		if err := w.S.DB.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
	}
	var quarter *time.Time
	if err := w.S.DB.QueryRow(ctx, `SELECT max(quarter_end) FROM sitca_imports WHERE imported_at IS NULL AND next_attempt<=now()`).Scan(&quarter); err != nil || quarter == nil {
		return err
	}
	day := quarter.Format(time.DateOnly)
	_, err := w.S.Queue(ctx, SITCAHoldingsKind, Params{Purpose: "sitca-quarter", Start: day, End: day}, nil)
	return err
}

// sitcaHoldingsStep runs an import job of a quarter: each step reads one fund
// company's holdings. The page is kept between steps, as the report answers
// a query that changes the quarter for the quarter's first company and the
// query is then posted again. It waits while the post-close window runs.
func (w *Worker) sitcaHoldingsStep(ctx context.Context, j job) error {
	if !j.Prepared {
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		if _, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1::bigint,company,$2::text,quarter_end,quarter_end FROM sitca_imports WHERE quarter_end=$3::date AND imported_at IS NULL ON CONFLICT DO NOTHING`,
			j.ID, SITCAHoldingsDataset, j.Params.End); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),
			state='queued',message=$2 WHERE id=$1 AND state='running'`, j.ID, "投信投顧公會基金季持股："+strings.ReplaceAll(j.Params.End, "-", "/")+" 季報"); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var busy bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())`).Scan(&busy); err != nil {
		return err
	}
	if busy {
		_, err := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '5 minutes',message='盤後收檔期間暫停，稍後續抓投信基金季持股',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID)
		return err
	}
	var id int64
	var company, date string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,symbol,start_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY symbol LIMIT 1`,
		j.ID).Scan(&id, &company, &date, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(sitcaPause):
	}
	var running bool
	if err = w.S.DB.QueryRow(ctx, "SELECT state='running' FROM jobs WHERE id=$1", j.ID).Scan(&running); err != nil || !running {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	quarterEnd, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return err
	}
	// The report's form state lasts as long as its session: a page kept
	// longer is read again.
	if w.sitca == nil || time.Since(w.sitcaOpened) > 10*time.Minute {
		w.sitca = nil
		session, err := openSITCA(ctx, provider.NewOfficialWithStore(w.S))
		if err != nil {
			return w.sitcaFailed(ctx, j, id, quarterEnd, company, attempts, err)
		}
		w.sitca, w.sitcaOpened = session, time.Now()
	}
	name := strings.TrimSpace(company + " " + w.sitca.CompanyName(company))
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, fmt.Sprintf("投信投顧公會基金季持股 · %s · %s", strings.ReplaceAll(date, "-", "/"), name))
	holdings, err := w.sitca.Holdings(ctx, quarterEnd.Format("200601"), company)
	if err == nil {
		var rows int
		if rows, err = saveSITCAHoldings(ctx, w.S, quarterEnd, company, holdings); err == nil {
			return w.sitcaItemResult(ctx, j, id, "fetched", rows, fmt.Sprintf("%s：%d 筆國內上市櫃持股", name, rows))
		}
	}
	return w.sitcaFailed(ctx, j, id, quarterEnd, company, attempts, err)
}

// sitcaFailed settles a company the report could not answer. A cooldown
// leaves the item untried and the job waits as long as asked; after a third
// failure of another kind the company waits half an hour for the next job.
func (w *Worker) sitcaFailed(ctx context.Context, j job, item int64, quarterEnd time.Time, company string, attempts int, err error) error {
	w.sitca = nil
	var cooldown *store.SourceCooldownError
	if errors.As(err, &cooldown) {
		delay := max(cooldown.RetryAfter, time.Minute)
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending',attempts=attempts-1 WHERE id=$1", item)
		_, saveErr := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+$2*interval '1 second',message='投信投顧公會要求暫緩，稍後續抓',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`,
			j.ID, delay.Seconds())
		return saveErr
	}
	if attempts < 2 {
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", item)
		return fmt.Errorf("%s %s: %w", quarterEnd.Format("2006-01"), company, err)
	}
	if _, saveErr := w.S.DB.Exec(ctx, `UPDATE sitca_imports SET error=$3,next_attempt=now()+interval '30 minutes' WHERE quarter_end=$1 AND company=$2`,
		quarterEnd, company, err.Error()); saveErr != nil {
		return saveErr
	}
	return w.sitcaItemResult(ctx, j, item, "failed", 0, err.Error())
}

// sitcaItemResult settles one company of an import job. Unlike the stocks'
// datasets, the report keeps its own progress in sitca_imports, not in the
// coverage of a stock.
func (w *Worker) sitcaItemResult(ctx context.Context, j job, item int64, state string, rows int, message string) error {
	err := pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "UPDATE job_items SET state=$2,row_count=$3,message=$4 WHERE id=$1", item, state, rows, message); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE jobs SET done=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state NOT IN ('pending','running')),
 failed=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state='failed'),updated_at=now() WHERE id=$1`, j.ID)
		return err
	})
	if err != nil {
		return err
	}
	_, err = w.S.DB.Exec(ctx, "UPDATE jobs SET state='queued',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'", j.ID)
	return err
}

// saveSITCAHoldings replaces a company's holdings of a quarter. A fund that
// lists a stock twice under one kind is stored as the sum.
func saveSITCAHoldings(ctx context.Context, s *store.Store, quarterEnd time.Time, company string, holdings []provider.SITCAHolding) (int, error) {
	type key struct{ fund, symbol, kind string }
	amounts := map[key]float64{}
	percents := map[key]*float64{}
	for _, h := range holdings {
		k := key{h.Fund, h.Symbol, h.Kind}
		amounts[k] += h.Amount
		if h.NAVPercent != nil {
			p := *h.NAVPercent
			if q := percents[k]; q != nil {
				p += *q
			}
			percents[k] = &p
		}
	}
	revision, err := s.Revision(ctx)
	if err != nil {
		return 0, err
	}
	return len(amounts), pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM sitca_fund_holdings WHERE quarter_end=$1 AND company=$2`, quarterEnd, company); err != nil {
			return err
		}
		batch := &pgx.Batch{}
		for k, amount := range amounts {
			batch.Queue(`INSERT INTO sitca_fund_holdings(quarter_end,company,fund,symbol,kind,amount,nav_percent,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
				quarterEnd, company, k.fund, k.symbol, k.kind, amount, percents[k], revision)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE sitca_imports SET imported_at=now(),row_count=$3,error=NULL WHERE quarter_end=$1 AND company=$2`, quarterEnd, company, len(amounts))
		return err
	})
}

// sitcaQuarterEnd reads a report quarter such as 202609 as its last day.
func sitcaQuarterEnd(quarter string) (time.Time, error) {
	t, err := time.Parse("200601", quarter)
	if err != nil || t.Month()%3 != 0 {
		return time.Time{}, fmt.Errorf("季別 %q 無效", quarter)
	}
	return t.AddDate(0, 1, -1), nil
}
