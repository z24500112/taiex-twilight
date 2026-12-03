package jobs

import (
	"context"
	"errors"
	"fmt"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// Lock an existing row first so a steady stream of corrections also reuses the job ID sequence.
func groupJob(ctx context.Context, tx pgx.Tx, kind string, p Params, message string) (int64, error) {
	rule := strconv.FormatInt(p.RuleID, 10)
	var id int64
	err := tx.QueryRow(ctx, `SELECT id FROM jobs WHERE checkpoint @> '{"grouped":true}'
 AND params->>'purpose'=$1 AND params->>'end'=$2 AND coalesce(params->>'rule_id','')=$3 FOR UPDATE`, p.Purpose, p.End, rule).Scan(&id)
	if !errors.Is(err, pgx.ErrNoRows) {
		return id, err
	}
	err = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,message,checkpoint) VALUES($1,$2,$3,'{"prepared":true,"grouped":true}')
 ON CONFLICT ((params->>'purpose'),(params->>'end'),(coalesce(params->>'rule_id',''))) WHERE checkpoint @> '{"grouped":true}'
 DO UPDATE SET kind=jobs.kind RETURNING id`, kind, marshal(p), message).Scan(&id)
	return id, err
}

// One checkpoint per symbol and end date. A fresh revision reopens only that symbol.
// Unfinished intervals retain their oldest start. Settled intervals restart at the new correction.
func addGroupItems(ctx context.Context, tx pgx.Tx, id int64, dataset string, symbols, starts, ends []string) error {
	if len(symbols) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `WITH req AS MATERIALIZED (SELECT s,min(lo::date) lo,hi::date hi FROM unnest($3::text[],$4::text[],$5::text[]) r(s,lo,hi) GROUP BY s,hi),
 updated AS (UPDATE job_items i SET start_date=CASE WHEN i.state='pending' THEN least(i.start_date,r.lo) ELSE r.lo END,
 state='pending',finished_at=NULL, attempts=CASE WHEN i.state='pending' THEN i.attempts ELSE 0 END,
 next_run=CASE WHEN i.state='pending' THEN i.next_run ELSE now() END,message=CASE WHEN i.state='pending' THEN i.message ELSE '' END
 FROM req r WHERE i.job_id=$1 AND i.dataset=$2 AND i.symbol=r.s AND i.end_date=r.hi AND i.state<>'running' RETURNING i.id)
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1,s,$2,lo,hi FROM req r WHERE NOT EXISTS (SELECT 1 FROM job_items i WHERE i.job_id=$1 AND i.dataset=$2 AND i.symbol=r.s AND i.end_date=r.hi)`,
		id, dataset, symbols, starts, ends)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE jobs SET state=CASE WHEN state IN ('paused','needs_input') THEN state WHEN c.next>now() THEN 'waiting' ELSE 'queued' END,
 total=c.total,done=c.done,failed=0,resolved_at=NULL,resolution='',next_run=c.next,updated_at=now(),report='{}',message=CASE WHEN kind='quality_audit' THEN '分批查核已更新的標的' ELSE '分批重算資料有異動的標的' END
 FROM (SELECT count(*) total,count(*) FILTER(WHERE state NOT IN ('pending','running')) done,
 coalesce(min(next_run) FILTER(WHERE state='pending'),now()) AS next FROM job_items WHERE job_id=$1)c WHERE id=$1`, id)
	return err
}

func datesFor(symbols []string, date string) []string {
	dates := make([]string, len(symbols))
	for i := range dates {
		dates[i] = date
	}
	return dates
}

// Move untouched checkpoints between batches. Finished items and their attempts stay on the original job.
func (w *Worker) adoptAutomaticBacklog(ctx context.Context) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id FROM jobs j WHERE state='queued' AND created_by IS NULL
 AND params->>'purpose' IN ('auto-analysis','current-analysis','auto-quality') AND NOT checkpoint @> '{"grouped":true}'
 AND params->>'end'<>'' AND next_run<=now() AND NOT EXISTS(SELECT 1 FROM job_items WHERE job_id=j.id AND (state NOT IN ('pending','fetched') OR (state='pending' AND (attempts<>0 OR next_run>now()))))
 AND ((params->>'purpose'='auto-quality' AND jsonb_typeof(params->'symbols')='array' AND params->'symbols'<>'[]'::jsonb)
 OR (params->>'purpose'<>'auto-quality' AND EXISTS(SELECT 1 FROM job_items WHERE job_id=j.id AND state='pending')))
 AND NOT EXISTS(SELECT 1 FROM job_dependencies WHERE prerequisite_id=j.id)
 AND NOT EXISTS(SELECT 1 FROM job_dependencies d JOIN jobs p ON p.id=d.prerequisite_id WHERE d.job_id=j.id AND p.state NOT IN ('completed','completed_with_errors'))
 ORDER BY id LIMIT 16 FOR UPDATE OF j SKIP LOCKED`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		for _, id := range ids {
			var p Params
			var kind string
			if err = tx.QueryRow(ctx, "SELECT kind,params FROM jobs WHERE id=$1", id).Scan(&kind, &p); err != nil {
				return err
			}
			symbols := p.Symbols
			var starts, ends []string
			dataset := "analysis"
			if p.Purpose == "auto-quality" {
				dataset = "quality"
				starts = datesFor(symbols, p.End)
				ends = starts
			} else {
				if err = tx.QueryRow(ctx, `SELECT coalesce(array_agg(symbol ORDER BY id),'{}'),coalesce(array_agg(start_date::text ORDER BY id),'{}'),
 coalesce(array_agg(end_date::text ORDER BY id),'{}') FROM job_items WHERE job_id=$1 AND state='pending'`, id).Scan(&symbols, &starts, &ends); err != nil {
					return err
				}
			}
			if len(symbols) == 0 {
				continue
			}
			p.Symbols = nil
			target, err := groupJob(ctx, tx, kind, p, "合併自動工作")
			if err != nil {
				return err
			}
			if err = addGroupItems(ctx, tx, target, dataset, symbols, starts, ends); err != nil {
				return err
			}
			if kind == "recalculate" {
				var finished []string
				if err = tx.QueryRow(ctx, `SELECT coalesce(array_agg(DISTINCT symbol),'{}') FROM job_items WHERE job_id=$1 AND state='fetched'`, id).Scan(&finished); err != nil {
					return err
				}
				if err = queueGroupQuality(ctx, tx, p.End, finished); err != nil {
					return err
				}
			}
			message := fmt.Sprintf("已保留已完成項目，剩餘 %d 項併入工作 #%d", len(symbols), target)
			if _, err = tx.Exec(ctx, `UPDATE job_items SET state='superseded',message=$2,finished_at=now() WHERE job_id=$1 AND state='pending'`, id, message); err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `UPDATE jobs SET state='completed',done=total,resolved_at=now(),resolution=$2,message=$2,updated_at=now(),
 checkpoint=checkpoint||jsonb_build_object('merged_into',$3::bigint) WHERE id=$1`, id, message, target); err != nil {
				return err
			}
		}
		return nil
	})
}
