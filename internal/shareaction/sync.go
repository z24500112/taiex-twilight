package shareaction

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"twstock/internal/store"

	"github.com/jackc/pgx/v5"
)

// The site's daily prices begin on First; a stock is looked at again for the
// days before the last look, whose share counts came later.
const (
	First    = "2021-08-02"
	lookBack = late + 15
)

const reductions = "TaiwanStockCapitalReductionReferencePrice"

// Sync looks at the stocks with days of trading since their last look until the
// time is up. today is the last day that may be looked at.
func Sync(ctx context.Context, s *store.Store, today string, budget time.Duration) error {
	deadline := time.Now().Add(budget)
	var first error
	failed := []string{}
	for time.Now().Before(deadline) && ctx.Err() == nil {
		// A day counts once its reference prices are in: they come after the
		// prices, and the counts of issued shares in the evening.
		rows, err := s.DB.Query(ctx, `SELECT i.symbol FROM instruments i LEFT JOIN share_action_scans d ON d.symbol=i.symbol AND d.version=$1
			CROSS JOIN LATERAL (SELECT max(date) AS date FROM dataset_records r WHERE r.symbol=i.symbol AND r.dataset='TaiwanStockPriceLimit' AND r.date<=$2::date) latest
			WHERE i.kind='stock' AND latest.date>COALESCE(d.through,$3::date-1) AND NOT i.symbol=ANY($4)
			ORDER BY d.through NULLS FIRST,i.symbol LIMIT 100`, Version, today, First, failed)
		if err != nil {
			return err
		}
		symbols, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		if len(symbols) == 0 {
			break
		}
		for _, symbol := range symbols {
			if err := Look(ctx, s, symbol, today); err != nil {
				failed = append(failed, symbol)
				if first == nil {
					first = fmt.Errorf("%s: %w", symbol, err)
				}
			}
			if time.Now().After(deadline) || ctx.Err() != nil {
				break
			}
		}
	}
	return first
}

// Look goes through one stock's days since its last look. A reduction that the
// exchange's own records prove is recorded for everything that reads them; a
// suspension with fewer shares and another reference price is left to an
// administrator.
func Look(ctx context.Context, s *store.Store, symbol, today string) error {
	from := First
	err := s.DB.QueryRow(ctx, `SELECT greatest(through-$3::int,$4::date)::text FROM share_action_scans WHERE symbol=$1 AND version=$2`, symbol, Version, lookBack, First).Scan(&from)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	found, err := Search(ctx, s, symbol, from, today)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		for _, f := range found {
			if err := keep(ctx, tx, symbol, f); err != nil {
				return err
			}
		}
		// Later data may explain what was left to an administrator: the
		// provider's own record, or a count that came a day late.
		if _, err := tx.Exec(ctx, `UPDATE share_action_checks c SET status='recorded',resolved_at=now() WHERE symbol=$1 AND status='review'
			AND EXISTS(SELECT 1 FROM dataset_records r WHERE r.symbol=c.symbol AND r.dataset='`+reductions+`' AND r.date>c.previous_date AND r.date<=c.date)`, symbol); err != nil {
			return err
		}
		// Up to the last reference price, and not the last price: that comes first.
		_, err := tx.Exec(ctx, `INSERT INTO share_action_scans(symbol,through,version) SELECT $1,COALESCE((SELECT max(date) FROM dataset_records
				WHERE symbol=$1 AND dataset='TaiwanStockPriceLimit' AND date<=$2::date),$2::date),$3
			ON CONFLICT(symbol) DO UPDATE SET through=EXCLUDED.through,version=EXCLUDED.version,scanned_at=now()`, symbol, today, Version)
		return err
	})
}

// Search is what Look would find from a day on; it writes nothing.
func Search(ctx context.Context, s *store.Store, symbol, from, today string) ([]Finding, error) {
	bars, err := loadBars(ctx, s, symbol, from, today)
	if err != nil || len(bars) < 2 {
		return nil, err
	}
	// The suspension of the first day began earlier.
	counts, err := collect(ctx, s, `SELECT date::text,(payload->>'NumberOfSharesIssued')::float8 FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockShareholding'
		AND date BETWEEN $2::date-10 AND $3::date AND jsonb_typeof(payload->'NumberOfSharesIssued')='number' ORDER BY date`,
		func(row pgx.CollectableRow) (c Count, err error) { return c, row.Scan(&c.Date, &c.Issued) }, symbol, bars[0].Date, today)
	if err != nil {
		return nil, err
	}
	recorded, err := collect(ctx, s, `SELECT date::text,0::float8,true FROM dataset_records WHERE symbol=$1 AND date>=$2::date
			AND dataset IN ('`+reductions+`','TaiwanStockSplitPrice','TaiwanStockParValueChange')
		UNION ALL SELECT date::text,0,true FROM dataset_records WHERE symbol=$1 AND date>=$2::date AND dataset='TaiwanStockDividendResult'
			AND COALESCE(payload->>'stock_or_cache_dividend','') NOT IN ('息','除息')
		UNION ALL SELECT payload->>'StockExDividendTradingDate',0,true FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
			AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND payload->>'StockExDividendTradingDate'>=to_char($2::date,'YYYY-MM-DD')
		UNION ALL SELECT * FROM (SELECT DISTINCT ON (payload->>'CashExDividendTradingDate') payload->>'CashExDividendTradingDate',
				COALESCE((payload->>'CashEarningsDistribution')::float8,0)+COALESCE((payload->>'CashStatutorySurplus')::float8,0),false
			FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
				AND payload->>'CashExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND payload->>'CashExDividendTradingDate'>=to_char($2::date,'YYYY-MM-DD')
			ORDER BY payload->>'CashExDividendTradingDate',payload->>'AnnouncementDate' DESC,revision DESC) cash`,
		func(row pgx.CollectableRow) (a Action, err error) { return a, row.Scan(&a.Date, &a.Cash, &a.Shares) }, symbol, bars[0].Date)
	if err != nil {
		return nil, err
	}
	par, err := parValue(ctx, s, symbol, today)
	if err != nil {
		return nil, err
	}
	return Find(bars, counts, recorded, par), nil
}

func keep(ctx context.Context, tx pgx.Tx, symbol string, f Finding) error {
	status := "review"
	if f.Reason != "" {
		status = "recorded"
	}
	tag, err := tx.Exec(ctx, `INSERT INTO share_action_checks(symbol,date,status,previous_date,close,reference,counted,issued_before,issued_after,reason)
		VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,'')::date,NULLIF($8::bigint,0),NULLIF($9::bigint,0),$10)
		ON CONFLICT(symbol,date) DO UPDATE SET status=EXCLUDED.status,counted=EXCLUDED.counted,issued_before=EXCLUDED.issued_before,
			issued_after=EXCLUDED.issued_after,reason=EXCLUDED.reason
		WHERE share_action_checks.status='review' AND EXCLUDED.status='recorded'`,
		symbol, f.Date, status, f.Previous.Date, f.Previous.Close, f.Price, f.Counted, int64(f.Before), int64(f.After), f.Reason)
	if err != nil || tag.RowsAffected() == 0 || status != "recorded" {
		return err
	}
	return Record(ctx, tx, symbol, f)
}

// Record puts a reduction among the provider's, for everything that reads them.
// The provider's own record of the day, should it come, takes its place.
func Record(ctx context.Context, tx pgx.Tx, symbol string, f Finding) error {
	payload, err := json.Marshal(map[string]any{"date": f.Date, "stock_id": symbol, "ClosingPriceonTheLastTradingDay": f.Previous.Close,
		"PostReductionReferencePrice": f.Price, "OpeningReferencePrice": f.Price, "ExrightReferencePrice": -1, "ReasonforCapitalReduction": f.Reason,
		"evidence": fmt.Sprintf("TWSE/TPEx issued shares %.0f -> %.0f on %s, reference price of %s", f.Before, f.After, f.Counted, f.Date)})
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT '`+reductions+`',$1,$2::date,'0',$3::jsonb,$4 WHERE NOT EXISTS(SELECT 1 FROM dataset_records
			WHERE dataset='`+reductions+`' AND symbol=$1 AND date>$5::date AND date<=$2::date)`, symbol, f.Date, payload, time.Now().UnixMicro(), f.Previous.Date)
	return err
}

func loadBars(ctx context.Context, s *store.Store, symbol, from, today string) ([]Bar, error) {
	// The day before from is where a suspension that ends after it began.
	return collect(ctx, s, `SELECT d.date::text,d.close,COALESCE((l.payload->>'reference_price')::float8,0),COALESCE((l.payload->>'limit_up')::float8>=9000,false),
			CASE WHEN d.date-d.last<4 THEN 0 ELSE (SELECT count(DISTINCT c.date) FROM calendar c WHERE c.is_open AND c.date>d.last AND c.date<d.date) END::int,
			CASE WHEN d.date-d.last<4 THEN '[]' ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object('Date',h.date,'Price',(h.payload->>'reference_price')::float8) ORDER BY h.date)
				FROM dataset_records h WHERE h.symbol=$1 AND h.dataset='TaiwanStockPriceLimit' AND h.date>d.last AND h.date<d.date
				AND jsonb_typeof(h.payload->'reference_price')='number' AND (h.payload->>'reference_price')::float8>0),'[]') END
		FROM (SELECT date,close::float8 AS close,lag(date) OVER (ORDER BY date) AS last FROM prices WHERE symbol=$1 AND close>0 AND market IN ('twse','tpex') AND date<=$3::date
			AND date>=COALESCE((SELECT max(date) FROM prices WHERE symbol=$1 AND close>0 AND date<$2::date),$2::date)) d
		LEFT JOIN LATERAL (SELECT payload FROM dataset_records r WHERE r.symbol=$1 AND r.dataset='TaiwanStockPriceLimit' AND r.date=d.date
			AND jsonb_typeof(r.payload->'reference_price')='number' LIMIT 1) l ON true ORDER BY d.date`,
		func(row pgx.CollectableRow) (b Bar, err error) {
			return b, row.Scan(&b.Date, &b.Close, &b.Reference, &b.Listing, &b.Closed, &b.Quotes)
		}, symbol, from, today)
}

// parValue is the par value of a stock's shares in TWD: the ordinary share
// capital of its last balance sheet over the shares counted by then, or 0 when
// they give none.
func parValue(ctx context.Context, s *store.Store, symbol, today string) (float64, error) {
	var stated float64
	err := s.DB.QueryRow(ctx, `SELECT COALESCE((SELECT (b.payload->>'value')::float8/(SELECT (h.payload->>'NumberOfSharesIssued')::float8 FROM dataset_records h
			WHERE h.symbol=b.symbol AND h.dataset='TaiwanStockShareholding' AND h.date<=b.date AND jsonb_typeof(h.payload->'NumberOfSharesIssued')='number'
				AND (h.payload->>'NumberOfSharesIssued')::float8>0 ORDER BY h.date DESC LIMIT 1)
		FROM dataset_records b WHERE b.symbol=$1 AND b.dataset='TaiwanStockBalanceSheet' AND b.payload->>'type'='OrdinaryShare' AND b.date<=$2::date
			AND jsonb_typeof(b.payload->'value')='number' ORDER BY b.date DESC LIMIT 1),0)`, symbol, today).Scan(&stated)
	if err != nil {
		return 0, err
	}
	for _, par := range []float64{10, 5, 2.5, 2, 1, .5, .4, .25, .2, .1} {
		if stated > par*.98 && stated < par*1.02 {
			return par, nil
		}
	}
	return 0, nil
}

func collect[T any](ctx context.Context, s *store.Store, sql string, scan pgx.RowToFunc[T], args ...any) ([]T, error) {
	rows, err := s.DB.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scan)
}
