package valuation

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

// Day is what a screening and the market list take of a stock's report on a
// trading day. A figure that cannot be derived is nil.
type Day struct {
	Date  string
	Close float64
	Range *Case
	// Discount is how far the close is below the range's middle, negative
	// above it.
	Discount *float64
	// River is the share of the last five years' weeks with a lower forward
	// price/earnings ratio.
	River *float64
	// Growth is the coming four quarters' estimated earnings per share over
	// the last four's.
	Growth *float64
	// Target is the analysts' target price against 90 days before.
	Target *float64
	// Return is the last four quarters' profit over the average equity.
	Return    *float64
	Character string
	Source    string
}

// Summarize takes a day's figures from its report.
func (c *Company) Summarize(r *Report) Day {
	d := Day{Date: r.Date, Close: r.Close, Range: r.Range, River: r.PE.Rank, Target: targetChange(r.Surveys, c.Splits, r.Date)}
	if r.Range != nil && r.Range.Mid > 0 {
		d.Discount = ptr(1 - r.Close/r.Range.Mid)
	}
	if r.Forward != nil {
		d.Source = r.Forward.Source
		if r.Earnings != nil && r.Earnings.EPS != nil && *r.Earnings.EPS > 0 {
			d.Growth = growth(r.Forward.EPS, *r.Earnings.EPS)
		}
	}
	if r.Earnings != nil {
		d.Return = r.Earnings.Return
	}
	if r.Character != nil {
		d.Character = r.Character.ID
	}
	return d
}

// targetChange compares the latest target price, no older than 90 days, with
// the last one of the 90 days before those; where there is none, with the
// first of the surveys since. A split between the two leaves no comparison.
// surveys are newest first.
func targetChange(surveys []SurveyRow, splits []string, day string) *float64 {
	t, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return nil
	}
	oldest, before90 := t.AddDate(0, 0, -surveyDays).Format(time.DateOnly), t.AddDate(0, 0, -2*surveyDays).Format(time.DateOnly)
	var latest, before *SurveyRow
	for i := range surveys {
		s := &surveys[i]
		if s.Target == nil {
			continue
		}
		if latest == nil {
			if s.Date < oldest {
				return nil
			}
			latest = s
			continue
		}
		if s.Date < before90 {
			break
		}
		before = s
		if s.Date < oldest {
			break
		}
	}
	if latest == nil || before == nil || *before.Target <= 0 {
		return nil
	}
	for _, split := range splits {
		if split > before.Date && split <= latest.Date {
			return nil
		}
	}
	return ptr(*latest.Target / *before.Target - 1)
}

// on is the company with the weeks as they stood on p's day: whole weeks
// before it, and the day itself as the last of its own.
func (c *Company) on(p Point) *Company {
	day, err := time.Parse(time.DateOnly, p.Date)
	if err != nil {
		return c
	}
	monday := day.AddDate(0, 0, -((int(day.Weekday()) + 6) % 7)).Format(time.DateOnly)
	n := 0
	for n < len(c.Points) && c.Points[n].Date < monday {
		n++
	}
	out := *c
	out.Points = append(append(make([]Point, 0, n+1), c.Points[:n]...), p)
	return &out
}

// Days derives a stock's figures of every trading day from first to last.
func Days(ctx context.Context, db Querier, symbol, first, last string) ([]Day, error) {
	c, err := load(ctx, db, symbol, first, last)
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(ctx, `SELECT p.date::text,p.close::double precision,COALESCE((r.payload->>'PBR')::double precision,0),COALESCE((r.payload->>'dividend_yield')::double precision,0),
  COALESCE((s.payload->>'NumberOfSharesIssued')::double precision,0) FROM prices p
 LEFT JOIN LATERAL (SELECT payload FROM dataset_records WHERE dataset='TaiwanStockPER' AND symbol=$1 AND date=p.date LIMIT 1) r ON true
 LEFT JOIN LATERAL (SELECT payload FROM dataset_records WHERE dataset='TaiwanStockShareholding' AND symbol=$1 AND date<=p.date AND date>p.date-14 ORDER BY date DESC LIMIT 1) s ON true
 WHERE p.symbol=$1 AND p.date BETWEEN $2::date AND $3::date AND p.close>0 ORDER BY p.date`, symbol, first, last)
	if err != nil {
		return nil, err
	}
	points, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Point, error) {
		var p Point
		return p, row.Scan(&p.Date, &p.Close, &p.PB, &p.Yield, &p.Issued)
	})
	if err != nil {
		return nil, err
	}
	out := make([]Day, 0, len(points))
	for _, p := range points {
		at := c.on(p)
		out = append(out, at.Summarize(Build(at, p.Date)))
	}
	return out, nil
}

// First is the first day of the table: the surveys start with 2023.
const First = "2023-01-03"

const (
	// againDays are computed anew each day: figures that arrived late.
	againDays  = 5
	dayWorkers = 4
	oldWorkers = 2
	// readySample stocks tell whether a day's price/book ratios are in.
	readySample = 60
)

// Sync keeps valuation_days current: the newest trading day with its prices
// and price/book ratios in, then each stock's history, for at most budget.
func Sync(ctx context.Context, s *store.Store, today string, budget time.Duration) error {
	deadline := time.Now().Add(budget)
	var day, again, signature string
	err := s.DB.QueryRow(ctx, `WITH open AS (SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$1::date AND date>=$1::date-30)
SELECT d.date::text,(SELECT min(date)::text FROM (SELECT date FROM open WHERE date<=d.date ORDER BY date DESC LIMIT $2) o),
 concat_ws('|',$3::text,d.date,n.stocks,n.ready,COALESCE((SELECT finished_at::text FROM postclose_days WHERE day=d.date),''))
FROM open d CROSS JOIN LATERAL (SELECT count(*) AS stocks,
  (SELECT count(*) FROM (SELECT p.symbol FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind='stock' WHERE p.date=d.date AND p.market IN ('twse','tpex') ORDER BY md5(p.symbol) LIMIT $4) x
    WHERE EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset='TaiwanStockPER' AND r.symbol=x.symbol AND r.date=d.date)) AS ready
  FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind='stock' WHERE p.date=d.date) n
WHERE n.stocks>0 AND n.ready>=0.9*least(n.stocks,$4) ORDER BY d.date DESC LIMIT 1`, today, againDays, Version, readySample).Scan(&day, &again, &signature)
	if err == pgx.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	if err = compute(ctx, s, deadline, dayWorkers, `SELECT p.symbol,CASE WHEN v.version=$2 THEN least($3::date,v.through) ELSE $3::date END::text,$1::text,$4::text FROM prices p
 JOIN instruments i ON i.symbol=p.symbol AND i.kind='stock' LEFT JOIN valuation_day_stocks v ON v.symbol=p.symbol
 WHERE p.date=$1::date AND p.close>0 AND (v.symbol IS NULL OR v.version<>$2 OR v.signature<>$4) ORDER BY p.amount DESC NULLS LAST LIMIT 400`, day, Version, again, signature); err != nil {
		return err
	}
	return compute(ctx, s, deadline, oldWorkers, `SELECT symbol,$2::text,(first-1)::text,'' FROM valuation_day_stocks WHERE version=$1 AND first>$2::date
 ORDER BY first DESC,symbol LIMIT 50`, Version, First)
}

type span struct{ symbol, from, to, signature string }

// compute works off the stocks pick names, over and over, until none is left
// or the time is up. A stock that fails is left for the next time.
func compute(ctx context.Context, s *store.Store, deadline time.Time, workers int, pick string, args ...any) error {
	var mu sync.Mutex
	failed := map[string]bool{}
	var first error
	for time.Now().Before(deadline) && ctx.Err() == nil {
		rows, err := s.DB.Query(ctx, pick, args...)
		if err != nil {
			return err
		}
		spans, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (span, error) {
			var v span
			return v, row.Scan(&v.symbol, &v.from, &v.to, &v.signature)
		})
		if err != nil {
			return err
		}
		spans = slices.DeleteFunc(spans, func(v span) bool { return failed[v.symbol] })
		if len(spans) == 0 {
			break
		}
		next := make(chan span)
		var wait sync.WaitGroup
		for range workers {
			wait.Go(func() {
				for v := range next {
					if err := save(ctx, s, v); err != nil {
						mu.Lock()
						failed[v.symbol] = true
						if first == nil {
							first = fmt.Errorf("%s: %w", v.symbol, err)
						}
						mu.Unlock()
					}
				}
			})
		}
		for _, v := range spans {
			if !time.Now().Before(deadline) || ctx.Err() != nil {
				break
			}
			next <- v
		}
		close(next)
		wait.Wait()
	}
	return first
}

// save replaces one stock's days of a span.
func save(ctx context.Context, s *store.Store, v span) error {
	days, err := Days(ctx, s.DB, v.symbol, v.from, v.to)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM valuation_days WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date`, v.symbol, v.from, v.to); err != nil {
			return err
		}
		rows := make([][]any, len(days))
		for i, d := range days {
			date, err := time.Parse(time.DateOnly, d.Date)
			if err != nil {
				return err
			}
			var low, mid, high *float64
			if d.Range != nil {
				low, mid, high = &d.Range.Low, &d.Range.Mid, &d.Range.High
			}
			rows[i] = []any{v.symbol, date, Version, d.Close, low, mid, high, d.Discount, d.River, d.Growth, d.Target, d.Return, d.Character, d.Source}
		}
		if _, err := tx.CopyFrom(ctx, pgx.Identifier{"valuation_days"}, []string{"symbol", "date", "version", "close", "low", "mid", "high", "discount", "river", "growth", "target_change", "roe", "character", "source"},
			pgx.CopyFromRows(rows)); err != nil {
			return err
		}
		// A history's span ends the day before the first; a new version starts over.
		_, err := tx.Exec(ctx, `INSERT INTO valuation_day_stocks(symbol,version,first,through,signature) VALUES($1,$2,$3::date,$4::date,$5)
 ON CONFLICT(symbol) DO UPDATE SET version=excluded.version,computed_at=now(),
  first=CASE WHEN valuation_day_stocks.version=excluded.version THEN least(valuation_day_stocks.first,excluded.first) ELSE excluded.first END,
  through=CASE WHEN valuation_day_stocks.version=excluded.version THEN greatest(valuation_day_stocks.through,excluded.through) ELSE excluded.through END,
  signature=CASE WHEN excluded.signature='' THEN valuation_day_stocks.signature ELSE excluded.signature END`, v.symbol, Version, v.from, v.to, v.signature)
		return err
	})
}
