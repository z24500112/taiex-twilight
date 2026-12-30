package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
)

func releaseDownload(purpose string) bool {
	return purpose == "release-dataset" || purpose == "release-repair"
}

// Each worker transfers deferred items from its own lane. The original ID,
// attempt log and the retry deadline survive the handoff.
func (w *Worker) dispatchReleaseRepairs(ctx context.Context) error {
	kind := "datasets"
	purposes := []string{"release-dataset", "chip-market-daily", "chip-history", "chip-history-core"}
	if w.Lane == "calculation" {
		kind = "recalculate"
		purposes = []string{"daily-analysis", "current-analysis", "auto-analysis"}
	}
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		// A request made by hand for branch reports hands over the ones the
		// source has none of as well: it would wait for them for good.
		rows, err := tx.Query(ctx, `SELECT j.id,coalesce(j.params->>'purpose',''),coalesce((j.params->>'rule_id')::bigint,0) FROM jobs j WHERE j.kind=$1 AND (j.params->>'purpose'=ANY($2)
 OR $1='datasets' AND coalesce(j.params->>'purpose','')='' AND j.params->'datasets' ? '`+branchReport+`' AND NOT EXISTS(SELECT 1 FROM job_items WHERE job_id=j.id AND state='pending' AND dataset NOT IN ('`+branchReport+`','TaiwanStockBrokerDailyConcentration')))
 AND j.state IN ('queued','waiting') AND first_pass_deferred(j.id)
 AND NOT EXISTS(SELECT 1 FROM job_items WHERE job_id=j.id AND state='running')
 AND NOT EXISTS(SELECT 1 FROM jobs root WHERE root.id=j.pipeline_id AND root.state='paused')
 ORDER BY j.id LIMIT 32 FOR UPDATE SKIP LOCKED`, kind, purposes)
		if err != nil {
			return err
		}
		type source struct {
			ID      int64
			Purpose string
			Rule    int64
		}
		parents, err := pgx.CollectRows(rows, pgx.RowToStructByPos[source])
		if err != nil || len(parents) == 0 {
			return err
		}
		pools := map[int64]bool{}
		for _, parent := range parents {
			id := parent.ID
			p := Params{Purpose: "release-repair"}
			if kind == "recalculate" {
				p = Params{Purpose: "calculation-repair", Profile: "finmind", RuleID: parent.Rule}
			} else if isChipBackfill(parent.Purpose) || parent.Purpose == "" {
				p.Purpose = "chip-repair"
			}
			pool, err := groupJob(ctx, tx, kind, p, "盤後缺口集中回補")
			if err != nil {
				return err
			}
			pools[pool] = true
			_, err = tx.Exec(ctx, `WITH pending AS MATERIALIZED (
 SELECT * FROM job_items WHERE job_id=$1 AND state='pending' AND retry_kind IN ('publication','source_missing','calculation') FOR UPDATE
 ), repair AS (
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,attempts,next_run,retry_kind,row_count,message)
 SELECT $2,symbol,dataset,start_date,end_date,'pending',attempts,next_run,retry_kind,row_count,message FROM pending
 ON CONFLICT(job_id,symbol,dataset,start_date,end_date) DO UPDATE SET
 state=CASE WHEN job_items.state='running' THEN 'running' ELSE 'pending' END,
 attempts=greatest(job_items.attempts,excluded.attempts),finished_at=NULL,
 next_run=CASE WHEN job_items.state IN ('pending','running') THEN job_items.next_run ELSE excluded.next_run END,
 retry_kind=CASE WHEN job_items.state IN ('pending','running') THEN job_items.retry_kind ELSE excluded.retry_kind END,
 message=CASE WHEN job_items.state IN ('pending','running') THEN job_items.message ELSE excluded.message END
 RETURNING id,symbol,dataset,start_date,end_date
 ), linked AS (
 INSERT INTO release_repair_links(source_item_id,repair_item_id)
 SELECT p.id,r.id FROM pending p JOIN repair r USING(symbol,dataset,start_date,end_date)
 ON CONFLICT(source_item_id) DO UPDATE SET repair_item_id=excluded.repair_item_id RETURNING *
 ), ownership AS (
 UPDATE postclose_gap_owners o SET item_id=l.repair_item_id FROM linked l WHERE o.item_id=l.source_item_id
 )
 UPDATE job_items i SET state='superseded',retry_kind='',finished_at=now(),message=$3 FROM linked l WHERE i.id=l.source_item_id`, id, pool, fmt.Sprintf("已轉交集中回補工作 #%d，保留原訂重試時間", pool))
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `WITH summary AS (
 SELECT dataset,state AS status,count(*) items,sum(row_count) AS rows FROM job_items WHERE job_id=$1 GROUP BY dataset,state
 ), finished AS (
 UPDATE jobs SET state=CASE WHEN EXISTS(SELECT 1 FROM summary WHERE status IN ('failed','unavailable')) THEN 'completed_with_errors' ELSE 'completed' END,
 done=total,message=$2,lease_until=NULL,updated_at=now(),report=(SELECT jsonb_agg(to_jsonb(s) ORDER BY dataset,status) FROM summary s)
 WHERE id=$1 RETURNING state,updated_at)
 UPDATE dataset_schedule_runs SET state=f.state,finished_at=f.updated_at,next_retry=NULL,checked_at=now() FROM finished f WHERE job_id=$1`, id, fmt.Sprintf("首輪完成，待補項目由工作 #%d 接續回補", pool))
			if err != nil {
				return err
			}
		}
		for pool := range pools {
			_, err = tx.Exec(ctx, `UPDATE jobs SET state=CASE WHEN state IN ('paused','needs_input') THEN state
 WHEN x.pending=0 THEN 'completed' WHEN x.wake>now() THEN 'waiting' ELSE 'queued' END,
 total=x.total,done=x.total-x.pending,resolved_at=NULL,resolution='',next_run=coalesce(x.wake,now()),message='集中回補，依各項原訂時間重試',updated_at=now()
 FROM (SELECT count(*) total,count(*) FILTER(WHERE state IN ('pending','running')) pending,min(next_run) FILTER(WHERE state='pending') wake
 FROM job_items WHERE job_id=$1)x WHERE id=$1`, pool)
			if err != nil {
				return err
			}
		}
		return nil
	})
}
