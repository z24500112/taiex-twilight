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

// The exchange's dealer tables reach back to 2004-12-17; the institutional
// history starts on 2012-05-02.
const (
	dealerHistoryFirst = "2004-12-17"
	dealerHistoryLast  = "2012-04-30"
)

// twseDealerSummary reads the exchange's dealer table of a day; tests
// replace it.
var twseDealerSummary = func(ctx context.Context, o *provider.Official, day time.Time) ([]provider.DealerTrade, error) {
	body, err := o.TWSEDealerSummary(ctx, day)
	if err != nil {
		return nil, err
	}
	return provider.ParseTWSEDealerSummary(body, day)
}

// syncDealerHistory fills dealer_history from the exchange's daily dealer
// tables, newest day first, for 25 seconds a call at most (it runs in the
// worker's schedule loop). Saturdays are asked too: the exchange traded on
// some (2007-09-29, 2012-02-04 among eleven). A day without a table (a
// holiday or an ordinary Saturday) has none.
// Only the stocks and ETFs the site lists are kept.
func (w *Worker) syncDealerHistory(ctx context.Context) error {
	if _, err := w.S.DB.Exec(ctx, `INSERT INTO dealer_history_imports(date)
 SELECT d::date FROM generate_series($1::date,$2::date,interval '1 day') d WHERE extract(isodow FROM d)<7
 ON CONFLICT DO NOTHING`, dealerHistoryFirst, dealerHistoryLast); err != nil {
		return err
	}
	official := provider.NewOfficialWithStore(w.S)
	official.HTTP.Timeout = 20 * time.Second
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		var day time.Time
		err := w.S.DB.QueryRow(ctx, `UPDATE dealer_history_imports SET next_attempt=now()+interval '30 minutes' WHERE date=(
  SELECT date FROM dealer_history_imports WHERE imported_at IS NULL AND next_attempt<=now()
  AND NOT EXISTS(SELECT 1 FROM postclose_days WHERE finished_at IS NULL AND starts_at<=now())
  ORDER BY date DESC LIMIT 1) RETURNING date`).Scan(&day)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		rows, err := twseDealerSummary(ctx, official, day)
		if err != nil {
			var cooldown *store.SourceCooldownError
			wait := "1 hour"
			if errors.As(err, &cooldown) {
				wait = fmt.Sprintf("%d seconds", int(cooldown.RetryAfter.Seconds())+1)
			}
			_, saveErr := w.S.DB.Exec(ctx, `UPDATE dealer_history_imports SET error=$2,next_attempt=now()+$3::interval WHERE date=$1`, day, err.Error(), wait)
			return fmt.Errorf("%s: %w", day.Format(time.DateOnly), errors.Join(err, saveErr))
		}
		symbols, buys, sells := make([]string, 0, len(rows)), make([]int64, 0, len(rows)), make([]int64, 0, len(rows))
		for _, r := range rows {
			symbols, buys, sells = append(symbols, r.Symbol), append(buys, r.Buy), append(sells, r.Sell)
		}
		if err = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
			tag, err := tx.Exec(ctx, `INSERT INTO dealer_history(symbol,date,dealer_buy,dealer_sell)
 SELECT s,$1,b,x FROM unnest($2::text[],$3::bigint[],$4::bigint[]) t(s,b,x) WHERE s IN (SELECT symbol FROM instruments)
 ON CONFLICT(symbol,date) DO UPDATE SET dealer_buy=excluded.dealer_buy,dealer_sell=excluded.dealer_sell`, day, symbols, buys, sells)
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `UPDATE dealer_history_imports SET imported_at=now(),row_count=$2,error=NULL WHERE date=$1`, day, tag.RowsAffected())
			return err
		}); err != nil {
			return err
		}
	}
	return nil
}
