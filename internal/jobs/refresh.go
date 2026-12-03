package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
)

// Transfer dirty symbols to durable current-day and historical jobs. A subsequent
// source correction creates another dirty entry, so no concurrent update is lost.
func (w *Worker) dispatchAnalysisRefresh(ctx context.Context) error {
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(7712311)"); err != nil {
		return err
	}
	// The same transaction consumes invalidations and publishes durable work. A
	// correction arriving after the row lock is released creates the next revision.
	var latest, seedKey string
	var rule int64
	if err = tx.QueryRow(ctx, `SELECT coalesce(max(date)::text,''), (SELECT max(id) FROM rules) FROM prices`).Scan(&latest, &rule); err != nil {
		return err
	}
	seedKey = fmt.Sprintf("%s/%d", latest, rule)
	if latest != "" && seedKey != w.seededAnalysis {
		_, err = tx.Exec(ctx, `INSERT INTO analysis_refresh(symbol,from_date)
 SELECT p.symbol,p.date FROM prices p JOIN instruments i USING(symbol)
 WHERE p.date=$1 AND i.kind='stock' AND NOT EXISTS(
 SELECT 1 FROM signals g WHERE g.symbol=p.symbol AND g.date=p.date AND g.profile='finmind' AND g.rule_id=$2)
 AND NOT EXISTS(SELECT 1 FROM job_items it JOIN jobs j ON j.id=it.job_id
 WHERE it.dataset='analysis' AND it.symbol=p.symbol AND it.end_date=p.date AND it.state IN ('pending','running')
 AND j.params->>'purpose'='current-analysis' AND j.params->>'rule_id'=$2::bigint::text)
 ON CONFLICT(symbol) DO UPDATE SET through_date=NULL`, latest, rule)
		if err != nil {
			return err
		}
	}
	if latest != "" {
		rows, err := tx.Query(ctx, `SELECT a.symbol,a.from_date::text,least(coalesce(a.through_date,$1::date),$1::date)::text, p.symbol IS NOT NULL AS current
 FROM analysis_refresh a LEFT JOIN prices p ON p.symbol=a.symbol AND p.date=$1 AND (a.through_date IS NULL OR a.through_date>=$1)
 WHERE a.from_date<=$1 AND NOT EXISTS (SELECT 1 FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE p.symbol IS NOT NULL AND i.symbol=a.symbol AND i.dataset='analysis' AND i.state IN ('pending','running')
 AND j.params->>'purpose'='current-analysis' AND j.params->>'rule_id'=$2::bigint::text AND i.end_date=$1 AND j.state IN ('queued','running','waiting','paused'))
 ORDER BY (p.symbol IS NOT NULL AND NOT EXISTS(SELECT 1 FROM signals g WHERE g.symbol=a.symbol AND g.date=$1 AND g.profile='finmind' AND g.rule_id=$2)) DESC,a.queued_at,a.symbol
 LIMIT 250 FOR UPDATE OF a SKIP LOCKED`, latest, rule)
		if err != nil {
			return err
		}
		type invalidation struct {
			symbol, from, through string
			current               bool
		}
		items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (invalidation, error) {
			var it invalidation
			err := row.Scan(&it.symbol, &it.from, &it.through, &it.current)
			return it, err
		})
		if err != nil {
			return err
		}
		var currentSymbols, historySymbols, historyStarts, historyEnds, consumed []string
		day, err := time.Parse(time.DateOnly, latest)
		if err != nil {
			return err
		}
		before := day.AddDate(0, 0, -1).Format(time.DateOnly)
		for _, it := range items {
			consumed = append(consumed, it.symbol)
			end := it.through
			if it.current {
				currentSymbols = append(currentSymbols, it.symbol)
				end = before
			}
			if it.from <= end {
				historySymbols = append(historySymbols, it.symbol)
				historyStarts = append(historyStarts, it.from)
				historyEnds = append(historyEnds, end)
			}
		}
		if len(currentSymbols) > 0 {
			id, err := groupJob(ctx, tx, "recalculate", Params{Profile: "finmind", Purpose: "current-analysis", RuleID: rule, End: latest}, "依現有資料更新當日結果")
			if err != nil {
				return err
			}
			dates := datesFor(currentSymbols, latest)
			if err = addGroupItems(ctx, tx, id, "analysis", currentSymbols, dates, dates); err != nil {
				return err
			}
		}
		if len(historySymbols) > 0 {
			if err := queueHistoryRefresh(ctx, tx, historySymbols, historyStarts, historyEnds, latest, rule); err != nil {
				return err
			}
		}
		if len(consumed) > 0 {
			if _, err = tx.Exec(ctx, `DELETE FROM analysis_refresh WHERE symbol=ANY($1)`, consumed); err != nil {
				return err
			}
		}
	}
	if err = tx.Commit(ctx); err == nil {
		w.seededAnalysis = seedKey
	}
	return err
}

// Extend an unstarted symbol's pending history interval under the same rule. Work that
// already ran, has a lease or was paused retains its own checkpoint.
func queueHistoryRefresh(ctx context.Context, tx pgx.Tx, symbols, starts, ends []string, latest string, rule int64) error {
	rows, err := tx.Query(ctx, `WITH requested AS MATERIALIZED (
 SELECT s,lo::date,hi::date FROM unnest($1::text[],$2::text[],$3::text[]) req(s,lo,hi)
 ), matches AS MATERIALIZED (
 SELECT r.s,r.lo,r.hi,p.id FROM requested r CROSS JOIN LATERAL (
 SELECT i.id FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE i.symbol=r.s AND i.dataset='analysis' AND i.state='pending' AND i.retry_kind='' AND i.attempts=0
 AND j.kind='recalculate' AND j.state IN ('queued','running') AND j.params->>'purpose'='auto-analysis'
 AND j.params->>'profile'='finmind' AND j.params->>'rule_id'=$4::bigint::text
 AND ((NOT j.checkpoint @> '{"grouped":true}' AND i.end_date=r.hi) OR
 (j.checkpoint @> '{"grouped":true}' AND j.params->>'end'=$5 AND i.start_date<=r.hi+1 AND r.lo<=i.end_date+1
 AND NOT EXISTS (SELECT 1 FROM job_items other WHERE other.job_id=j.id AND other.dataset=i.dataset
 AND other.symbol=i.symbol AND other.end_date=greatest(i.end_date,r.hi) AND other.id<>i.id)))
 ORDER BY (i.end_date=r.hi) DESC,i.start_date,i.id LIMIT 1 FOR UPDATE OF i,j SKIP LOCKED)p
 ), reused AS (
 UPDATE job_items i SET start_date=least(i.start_date,m.lo),end_date=greatest(i.end_date,m.hi) FROM matches m WHERE i.id=m.id RETURNING i.symbol
 ) SELECT s,lo::text,hi::text FROM requested r WHERE NOT EXISTS(SELECT 1 FROM reused WHERE symbol=r.s)`, symbols, starts, ends, rule, latest)
	if err != nil {
		return err
	}
	defer rows.Close()
	var syms, lo, hi []string
	for rows.Next() {
		var a, b, c string
		if err = rows.Scan(&a, &b, &c); err != nil {
			return err
		}
		syms = append(syms, a)
		lo = append(lo, b)
		hi = append(hi, c)
	}
	if err = rows.Err(); err != nil || len(syms) == 0 {
		return err
	}
	id, err := groupJob(ctx, tx, "recalculate", Params{Profile: "finmind", Purpose: "auto-analysis", RuleID: rule, End: latest}, "重算歷史資料修訂區間")
	if err != nil {
		return err
	}
	return addGroupItems(ctx, tx, id, "analysis", syms, lo, hi)
}
