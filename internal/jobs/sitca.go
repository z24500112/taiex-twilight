package jobs

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// sitcaEarliest is the first quarter the fund holdings report offers.
const sitcaEarliest = "202112"

// sitcaReport is the funds' quarterly holdings report as served.
type sitcaReport interface {
	Offered() (quarters, companies []string)
	Holdings(ctx context.Context, quarter, company string) ([]provider.SITCAHolding, error)
}

// openSITCA reads the report page; tests replace it.
var openSITCA = func(ctx context.Context, o *provider.Official) (sitcaReport, error) { return o.OpenSITCA(ctx) }

// syncSITCAHoldings imports the funds' quarterly holdings report one fund
// company and quarter a minute, outside the post-close window: the newest
// quarter first, then back to the first one the report offers. Once a day it
// reads the quarters and companies the report lists, so a new quarter is
// queued when it is published.
func (w *Worker) syncSITCAHoldings(ctx context.Context, now time.Time) error {
	var busy bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())`).Scan(&busy); err != nil || busy {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	var session sitcaReport
	var discover bool
	if err := w.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT (value->>'at')::timestamptz<now()-interval '1 day' FROM settings WHERE key='sitca-holdings-discovered'),true)`).Scan(&discover); err != nil {
		return err
	}
	if discover {
		var err error
		if session, err = openSITCA(ctx, official); err != nil {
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
	var quarterEnd time.Time
	var company string
	err := w.S.DB.QueryRow(ctx, `UPDATE sitca_imports SET next_attempt=now()+interval '30 minutes' WHERE (quarter_end,company)=(
 SELECT quarter_end,company FROM sitca_imports WHERE imported_at IS NULL AND next_attempt<=now() ORDER BY quarter_end DESC,company LIMIT 1 FOR UPDATE SKIP LOCKED)
 RETURNING quarter_end,company`).Scan(&quarterEnd, &company)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if session == nil {
		if session, err = openSITCA(ctx, official); err != nil {
			return w.sitcaFailed(ctx, quarterEnd, company, err)
		}
	}
	holdings, err := session.Holdings(ctx, quarterEnd.Format("200601"), company)
	if err == nil {
		err = saveSITCAHoldings(ctx, w.S, quarterEnd, company, holdings)
	}
	if err != nil {
		return w.sitcaFailed(ctx, quarterEnd, company, err)
	}
	return nil
}

func (w *Worker) sitcaFailed(ctx context.Context, quarterEnd time.Time, company string, err error) error {
	retry := 30 * time.Minute
	var cooldown *store.SourceCooldownError
	if errors.As(err, &cooldown) {
		retry = max(cooldown.RetryAfter, time.Minute)
	}
	_, saveErr := w.S.DB.Exec(ctx, `UPDATE sitca_imports SET error=$3,next_attempt=now()+$4*interval '1 second' WHERE quarter_end=$1 AND company=$2`,
		quarterEnd, company, err.Error(), retry.Seconds())
	return errors.Join(fmt.Errorf("%s %s: %w", quarterEnd.Format("2006-01"), company, err), saveErr)
}

// saveSITCAHoldings replaces a company's holdings of a quarter. A fund that
// lists a stock twice under one kind is stored as the sum.
func saveSITCAHoldings(ctx context.Context, s *store.Store, quarterEnd time.Time, company string, holdings []provider.SITCAHolding) error {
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
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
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
