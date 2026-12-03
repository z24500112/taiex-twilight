package jobs

import (
	"context"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

// The import horizon controls adding unknown instruments, not updating the
// lifecycle of instruments already in the database. Later trading protects
// market transfers/relistings from being mislabeled as inactive.
func (w *Worker) saveDelisting(ctx context.Context, rows []map[string]any, horizon string) error {
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	rev, err := w.S.Revision(ctx)
	if err != nil {
		return err
	}
	for _, r := range rows {
		symbol, date := provider.S(r, "stock_id"), provider.S(r, "date")
		if !stockCode.MatchString(symbol) && !etfCode.MatchString(symbol) {
			continue
		}
		if _, err := time.Parse("2006-01-02", date); err != nil {
			continue
		}
		kind := "stock"
		if etfCode.MatchString(symbol) {
			kind = "etf"
		}
		_, err = tx.Exec(ctx, `INSERT INTO instruments(symbol,name,kind,delisted_on)
   SELECT $1,$2,$3,$4::date WHERE ($4::date >= $5::date OR EXISTS(SELECT 1 FROM instruments WHERE symbol=$1))
    AND NOT EXISTS(SELECT 1 FROM prices WHERE symbol=$1 AND date>$4::date AND volume>0)
    AND NOT EXISTS(SELECT 1 FROM official_listing_state WHERE symbol=$1)
   ON CONFLICT(symbol) DO UPDATE SET delisted_on=excluded.delisted_on,updated_at=now()
   WHERE instruments.delisted_on IS DISTINCT FROM excluded.delisted_on`, symbol, provider.S(r, "stock_name"), kind, date, horizon)
		if err != nil {
			return err
		}
		if err = store.Raw(ctx, tx, "finmind", "delisting", symbol, date, []map[string]any{r}, rev); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// Reapply stored source evidence after an interpretation fix without downloading
// the same upstream rows again. Recalculation uses the existing durable queue.
func (w *Worker) RepairStoredEvidence(ctx context.Context, end string) (int64, error) {
	day, err := time.Parse("2006-01-02", end)
	if err != nil {
		return 0, err
	}
	rows, err := w.S.JSON(ctx, `SELECT payload FROM dataset_records WHERE dataset='TaiwanStockDelisting' ORDER BY date`)
	if err != nil {
		return 0, err
	}
	if err = w.saveDelisting(ctx, rows, day.AddDate(-5, 0, 0).Format("2006-01-02")); err != nil {
		return 0, err
	}
	result, err := w.S.DB.Exec(ctx, `WITH dates AS (
 SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$1 ORDER BY date DESC LIMIT 20
 ) INSERT INTO analysis_refresh(symbol,from_date)
 SELECT DISTINCT b.symbol,(SELECT min(date) FROM dates)
 FROM effective_broker_daily b JOIN dates USING(date) JOIN instruments i USING(symbol)
 WHERE b.confirmed_no_trades AND i.kind='stock'
 ON CONFLICT(symbol) DO UPDATE SET through_date=NULL,from_date=LEAST(analysis_refresh.from_date,excluded.from_date)`, end)
	if err != nil {
		return 0, err
	}
	return result.RowsAffected(), nil
}
