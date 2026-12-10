package jobs

import (
	"context"
	"errors"
	"fmt"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"

	"github.com/jackc/pgx/v5"
)

// etfQuarterEarliest is the first quarter of MOPS's report of the listed
// ETFs' holdings that the trust estimate uses: SITCA's report, which prices
// it, starts at 2021 Q4 too.
const etfQuarterEarliest = "2021-12-31"

// etfQuarterHoldingsPage reads MOPS's page of a quarter; tests replace it.
var etfQuarterHoldingsPage = func(ctx context.Context, o *provider.Official, report string, year, season int) ([]byte, error) {
	return o.ETFQuarterHoldingsPage(ctx, report, year, season)
}

// syncETFQuarterHoldings imports MOPS's reports of the listed ETFs' holdings
// (passive and active), one quarter of one report a call: the newest quarter
// not imported yet first, back to 2021 Q4. A quarter is asked for once 30
// days have passed since its end; a quarter MOPS has no funds for is asked
// again a day later, unless it ended over 120 days ago (the active ETFs
// started in 2025).
func (w *Worker) syncETFQuarterHoldings(ctx context.Context, now time.Time) error {
	day := now.Format(time.DateOnly)
	if _, err := w.S.DB.Exec(ctx, `INSERT INTO etf_quarter_imports(quarter_end,report)
 SELECT (date_trunc('quarter',q)+interval '3 months'-interval '1 day')::date,r FROM generate_series($1::date,$2::date-30,interval '3 months') q
 CROSS JOIN unnest(ARRAY['passive','active']) r
 WHERE (date_trunc('quarter',q)+interval '3 months'-interval '1 day')::date<=$2::date-30
 ON CONFLICT DO NOTHING`, etfQuarterEarliest, day); err != nil {
		return err
	}
	var quarter time.Time
	var report string
	err := w.S.DB.QueryRow(ctx, `UPDATE etf_quarter_imports SET next_attempt=now()+interval '30 minutes' WHERE (quarter_end,report)=(
  SELECT quarter_end,report FROM etf_quarter_imports WHERE imported_at IS NULL AND next_attempt<=now()
  AND NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
  ORDER BY quarter_end DESC,report DESC LIMIT 1) RETURNING quarter_end,report`).Scan(&quarter, &report)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	year, season := quarter.Year()-1911, int(quarter.Month())/3
	page, err := etfQuarterHoldingsPage(ctx, provider.NewOfficialWithStore(w.S), report, year, season)
	var rows []provider.ETFQuarterHolding
	if err == nil {
		rows, err = provider.ParseETFQuarterHoldings(page, year, season)
	}
	if err == nil && rows == nil {
		if quarter.Before(now.AddDate(0, 0, -120)) {
			_, err = w.S.DB.Exec(ctx, `UPDATE etf_quarter_imports SET imported_at=now(),row_count=0,error='這一季沒有基金' WHERE quarter_end=$1 AND report=$2`, quarter, report)
		} else {
			_, err = w.S.DB.Exec(ctx, `UPDATE etf_quarter_imports SET next_attempt=now()+interval '1 day',error='觀測站尚未公布這一季的基金持股' WHERE quarter_end=$1 AND report=$2`, quarter, report)
		}
		return err
	}
	if err == nil {
		err = saveETFQuarterHoldings(ctx, w.S, quarter, report, rows)
	}
	if err != nil {
		var cooldown *store.SourceCooldownError
		if errors.As(err, &cooldown) {
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE etf_quarter_imports SET next_attempt=now()+$3::interval WHERE quarter_end=$1 AND report=$2`, quarter, report, fmt.Sprintf("%d seconds", int(cooldown.RetryAfter.Seconds())+1))
			return errors.Join(err, saveErr)
		}
		_, saveErr := w.S.DB.Exec(ctx, `UPDATE etf_quarter_imports SET error=$3 WHERE quarter_end=$1 AND report=$2`, quarter, report, err.Error())
		return fmt.Errorf("%s %s: %w", quarter.Format("2006-01"), report, errors.Join(err, saveErr))
	}
	return nil
}

func saveETFQuarterHoldings(ctx context.Context, s *store.Store, quarter time.Time, report string, rows []provider.ETFQuarterHolding) error {
	revision, err := s.Revision(ctx)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM etf_quarter_holdings WHERE quarter_end=$1 AND report=$2`, quarter, report); err != nil {
			return err
		}
		// A fund may list a stock twice (two share classes of one line):
		// the ratios add up.
		batch := &pgx.Batch{}
		for _, r := range rows {
			batch.Queue(`INSERT INTO etf_quarter_holdings(quarter_end,company,fund,symbol,ratio,revision,report) VALUES($1,$2,$3,$4,$5,$6,$7)
 ON CONFLICT(quarter_end,company,fund,symbol) DO UPDATE SET ratio=etf_quarter_holdings.ratio+excluded.ratio`, quarter, r.Company, r.Fund, r.Symbol, r.Ratio, revision, report)
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE etf_quarter_imports SET imported_at=now(),row_count=$3,error=NULL WHERE quarter_end=$1 AND report=$2`, quarter, report, len(rows))
		return err
	})
}
