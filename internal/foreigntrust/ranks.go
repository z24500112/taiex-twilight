// Package foreigntrust computes 外投本比: the net buying of the foreign
// investors (with the foreign dealers) and the investment trusts over a
// period, each day's buying and selling cut to whole lots, as a share of the
// issued shares in force on the last day, and that share's rank among the
// listed stocks of both exchanges (1 = the largest). The worker computes
// every market day into foreign_trust_ranks (Sync); screenings, strategies
// and the market list read the same rows.
package foreigntrust

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

var Periods = []int{1, 5, 10, 20}

// First is the first day with the institutions' figures of every listed
// stock; a period starting earlier has no value.
const First = "2021-08-02"

const Algorithm = "foreign-trust-capital-rank-v1"

// signatures describes what each open day from..to is computed
// from: its prices, the institutions' rows and their latest revision, and the
// end of that day's post-close imports (the issued shares arrive with them).
func signatures(ctx context.Context, db pgx.Tx, from, to string) (map[string]string, error) {
	rows, err := db.Query(ctx, `SELECT c.date::text,concat_ws('|',count(p.symbol),count(n.symbol),COALESCE(max(n.revision),0),
 COALESCE((SELECT finished_at::text FROM postclose_days WHERE day=c.date),''))
 FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $1::date AND $2::date) c
 LEFT JOIN prices p ON p.date=c.date AND p.market IN ('twse','tpex')
 LEFT JOIN institutional n ON n.symbol=p.symbol AND n.date=p.date
 GROUP BY c.date`, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var date, signature string
		if err = rows.Scan(&date, &signature); err != nil {
			return nil, err
		}
		out[date] = signature
	}
	return out, rows.Err()
}

// Refresh computes the open days from..to again. A day's
// stocks are those with a price on either exchange that day; a stock without
// an institutions' row on a day they reported bought and sold nothing. A
// period has a value once each of its days, none before First,
// has the institutions' rows of both exchanges.
func Refresh(ctx context.Context, s *store.Store, from, to string) error {
	if from < First {
		from = First
	}
	if from > to {
		return nil
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		// Read first: figures arriving while the days are computed leave an
		// older signature behind, and the next sync computes them again.
		marks, err := signatures(ctx, tx, from, to)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM foreign_trust_ranks WHERE date BETWEEN $1::date AND $2::date`, from, to); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `WITH open AS(
 SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $3::date AND $2::date
),span AS(
 SELECT COALESCE((SELECT min(date) FROM(SELECT date FROM open WHERE date<$1::date ORDER BY date DESC LIMIT 19)w),$1::date) AS start
),cal AS(
 SELECT o.date,row_number() OVER(ORDER BY o.date) n FROM open o,span WHERE o.date>=span.start
),flow AS(
 SELECT p.symbol,p.date,c.n,p.market,(n.symbol IS NOT NULL) reported,
  COALESCE(n.foreign_buy/1000-n.foreign_sell/1000+n.trust_buy/1000-n.trust_sell/1000,0) lots
 FROM cal c JOIN prices p ON p.date=c.date AND p.market IN ('twse','tpex')
 JOIN instruments i ON i.symbol=p.symbol AND i.kind='stock'
 LEFT JOIN institutional n ON n.symbol=p.symbol AND n.date=p.date
),days AS(
 SELECT c.date,c.n,(COALESCE(bool_or(f.reported AND f.market='twse'),false) AND COALESCE(bool_or(f.reported AND f.market='tpex'),false))::int has
 FROM cal c LEFT JOIN flow f ON f.date=c.date GROUP BY c.date,c.n
),valid AS(
 SELECT date,has=1 ok1,
  count(*) OVER w5=5 AND min(has) OVER w5=1 ok5,
  count(*) OVER w10=10 AND min(has) OVER w10=1 ok10,
  count(*) OVER w20=20 AND min(has) OVER w20=1 ok20
 FROM days WINDOW w5 AS(ORDER BY n ROWS BETWEEN 4 PRECEDING AND CURRENT ROW),
  w10 AS(ORDER BY n ROWS BETWEEN 9 PRECEDING AND CURRENT ROW),
  w20 AS(ORDER BY n ROWS BETWEEN 19 PRECEDING AND CURRENT ROW)
),sums AS(
 SELECT symbol,date,lots lots1,
  sum(lots) OVER(PARTITION BY symbol ORDER BY n RANGE BETWEEN 4 PRECEDING AND CURRENT ROW) lots5,
  sum(lots) OVER(PARTITION BY symbol ORDER BY n RANGE BETWEEN 9 PRECEDING AND CURRENT ROW) lots10,
  sum(lots) OVER(PARTITION BY symbol ORDER BY n RANGE BETWEEN 19 PRECEDING AND CURRENT ROW) lots20
 FROM flow
),picked AS(
 SELECT s.symbol,s.date,sh.issued,s.lots1,
  CASE WHEN v.ok5 THEN s.lots5 END lots5,CASE WHEN v.ok10 THEN s.lots10 END lots10,CASE WHEN v.ok20 THEN s.lots20 END lots20
 FROM sums s JOIN valid v ON v.date=s.date AND v.ok1
 JOIN LATERAL(SELECT issued FROM shares WHERE symbol=s.symbol AND date<=s.date ORDER BY date DESC LIMIT 1)sh ON sh.issued>0
 WHERE s.date BETWEEN $1::date AND $2::date
),ratios AS(
 SELECT *,lots1*1000::float8/issued ratio1,lots5*1000::float8/issued ratio5,lots10*1000::float8/issued ratio10,lots20*1000::float8/issued ratio20 FROM picked
)
INSERT INTO foreign_trust_ranks(symbol,date,issued,lots1,lots5,lots10,lots20,ratio1,ratio5,ratio10,ratio20,rank1,rank5,rank10,rank20)
SELECT symbol,date,issued,lots1,lots5,lots10,lots20,ratio1,ratio5,ratio10,ratio20,
 rank() OVER(PARTITION BY date ORDER BY ratio1 DESC),
 CASE WHEN ratio5 IS NOT NULL THEN rank() OVER(PARTITION BY date ORDER BY ratio5 DESC NULLS LAST) END,
 CASE WHEN ratio10 IS NOT NULL THEN rank() OVER(PARTITION BY date ORDER BY ratio10 DESC NULLS LAST) END,
 CASE WHEN ratio20 IS NOT NULL THEN rank() OVER(PARTITION BY date ORDER BY ratio20 DESC NULLS LAST) END
FROM ratios`, from, to, First); err != nil {
			return err
		}
		dates, values := make([]string, 0, len(marks)), make([]string, 0, len(marks))
		for date, mark := range marks {
			dates, values = append(dates, date), append(values, mark)
		}
		_, err = tx.Exec(ctx, `INSERT INTO foreign_trust_rank_days(date,signature,row_count,computed_at)
 SELECT d::date,m,(SELECT count(*) FROM foreign_trust_ranks r WHERE r.date=d::date),now() FROM unnest($1::text[],$2::text[]) t(d,m)
 ON CONFLICT(date) DO UPDATE SET signature=excluded.signature,row_count=excluded.row_count,computed_at=excluded.computed_at`, dates, values)
		return err
	})
}

// recentDays is how many of the latest open days are checked against
// their signatures: a 20-day period and a few days of late corrections.
const recentDays = 25

// Sync keeps the table current: the latest open days whose
// figures changed are computed again from the first such day, then the days
// of the history not yet computed, newest first, for at most budget.
func Sync(ctx context.Context, s *store.Store, today string, budget time.Duration) error {
	deadline := time.Now().Add(budget)
	var recent string
	if err := s.DB.QueryRow(ctx, `SELECT COALESCE((SELECT min(date)::text FROM(SELECT DISTINCT date FROM calendar
 WHERE is_open AND date BETWEEN $1::date AND $2::date ORDER BY date DESC LIMIT $3)d),'')`, First, today, recentDays).Scan(&recent); err != nil || recent == "" {
		return err
	}
	var changed string
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		marks, err := signatures(ctx, tx, recent, today)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT date::text,signature FROM foreign_trust_rank_days WHERE date BETWEEN $1::date AND $2::date`, recent, today)
		if err != nil {
			return err
		}
		defer rows.Close()
		stored := map[string]string{}
		for rows.Next() {
			var date, signature string
			if err = rows.Scan(&date, &signature); err != nil {
				return err
			}
			stored[date] = signature
		}
		for date, mark := range marks {
			if stored[date] != mark && (changed == "" || date < changed) {
				changed = date
			}
		}
		return rows.Err()
	})
	if err != nil {
		return err
	}
	if changed != "" {
		if err = Refresh(ctx, s, changed, today); err != nil {
			return err
		}
	}
	for time.Now().Before(deadline) {
		var from, to string
		if err = s.DB.QueryRow(ctx, `SELECT COALESCE(min(date)::text,''),COALESCE(max(date)::text,'') FROM(
 SELECT c.date FROM(SELECT DISTINCT date FROM calendar WHERE is_open AND date>=$1::date AND date<$2::date)c
 WHERE NOT EXISTS(SELECT 1 FROM foreign_trust_rank_days d WHERE d.date=c.date) ORDER BY c.date DESC LIMIT 60)m`, First, recent).Scan(&from, &to); err != nil || from == "" {
			return err
		}
		if err = Refresh(ctx, s, from, to); err != nil {
			return err
		}
	}
	return nil
}
