package jobs

import (
	"context"
	"github.com/jackc/pgx/v5"
)

// Scan recent pre-upgrade checkpoints first in bounded ID ranges. Commit the cursor with
// the restored items so interruption never loses or replays a completed batch.
func (w *Worker) restorePostcloseGaps(ctx context.Context) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		var after, through int64
		err := tx.QueryRow(ctx, "SELECT after_item,through_item FROM postclose_gap_scan WHERE after_item<through_item FOR UPDATE SKIP LOCKED").Scan(&after, &through)
		if err == pgx.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		scanned := min(after+20000, through)
		low, high := through-scanned, through-after
		_, err = tx.Exec(ctx, `WITH candidates AS MATERIALIZED (
 SELECT i.id, i.state prior, i.message prior_message, i.row_count, i.attempts, j.params->>'purpose' AS purpose
 FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE i.id>$1 AND i.id<=$2 AND j.state IN ('queued','waiting','completed','completed_with_errors')
 AND ((j.params->>'purpose'='release-dataset' AND (i.state='failed' OR (i.state='no_data' AND i.message LIKE '%目標日期%') OR (i.state='pending' AND i.retry_kind='' AND i.message LIKE '目標日期尚未發布%')))
 OR (j.kind='official' AND j.params->>'purpose'='daily-core' AND i.state='failed')
 OR (j.kind='market_data' AND i.state='failed' AND EXISTS(SELECT 1 FROM market_schedule_runs m WHERE m.job_id=j.id))
 OR (i.dataset='TaiwanStockTradingDailyReport' AND i.state IN ('skipped','no_data','partial') AND EXISTS(
 SELECT 1 FROM coverage c WHERE c.dataset=i.dataset AND c.symbol=i.symbol AND c.start_date=i.start_date AND c.end_date=i.end_date AND c.status IN ('source_missing','partial'))))
 AND (j.kind='market_data' OR postclose_gap_evidence(i.dataset,i.symbol,i.end_date)='')
 AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.dataset=i.dataset AND c.symbol=i.symbol AND c.start_date=i.start_date AND c.end_date=i.end_date
 AND c.status IN ('fetched','no_trades') AND c.checked_at>coalesce(i.finished_at,i.started_at,j.created_at))
 FOR UPDATE OF i
 ), restored AS (
 UPDATE job_items i SET state='pending',retry_kind='source_missing',
 next_run=CASE WHEN c.prior='pending' THEN i.next_run ELSE now() END,
 lease_until=NULL,execution_id=NULL,finished_at=NULL,message='接續先前未補齊的資料，等待核對'
 FROM candidates c WHERE i.id=c.id AND claim_postclose_gap(i,CASE WHEN c.purpose='release-dataset' THEN i.end_date ELSE i.start_date END)
 RETURNING i.id,i.job_id,c.prior,c.prior_message,c.row_count,c.attempts
 ), history AS (INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count)
 SELECT job_id,id,attempts,prior,prior_message,row_count FROM restored)
 UPDATE jobs j SET state='queued',next_run=now(),updated_at=now(),
 done=greatest(0,done-(SELECT count(*) FROM restored r WHERE r.job_id=j.id AND prior<>'pending')),
 failed=greatest(0,failed-(SELECT count(*) FROM restored r WHERE r.job_id=j.id AND prior='failed')),
 resolved_at=NULL,resolution=''
 WHERE j.id IN(SELECT job_id FROM restored) AND j.state IN ('queued','waiting','completed','completed_with_errors')`, low, high)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE postclose_gap_scan SET after_item=$1", scanned)
		return err
	})
}

// Resolve saved empty responses when independent evidence arrives, even if the next API retry
// is days away. Parent locks exclude active downloads and keep reports and checkpoints atomic.
func (w *Worker) reconcileBrokerAbsences(ctx context.Context) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `WITH parents AS MATERIALIZED (
 SELECT j.id FROM jobs j WHERE j.kind='datasets' AND j.params->>'purpose' IN ('release-dataset','release-repair','chip-repair','chip-market-daily')
 AND j.state IN ('waiting','queued','completed','completed_with_errors')
 AND NOT EXISTS(SELECT 1 FROM jobs root WHERE root.id=j.pipeline_id AND root.state='paused')
 AND EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id
 AND ((i.dataset='TaiwanStockBrokerDailyConcentration' AND i.state='no_data') OR (i.state='pending' AND i.retry_kind IN ('source_missing','publication') AND i.dataset IN ('TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport','TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell'))))
 ORDER BY j.id FOR UPDATE OF j SKIP LOCKED
 ), proven AS MATERIALIZED (
 SELECT i.id,i.state prior,i.message prior_message,b.state,b.message
 FROM parents j JOIN job_items i ON i.job_id=j.id CROSS JOIN LATERAL trading_gap_absence(i.dataset,i.symbol,i.end_date) b
 WHERE ((i.state='no_data' AND i.dataset='TaiwanStockBrokerDailyConcentration') OR (i.state='pending' AND i.retry_kind IN ('source_missing','publication')))
 AND (i.start_date=i.end_date OR i.state='no_data' OR i.retry_kind='publication' OR (i.dataset='TaiwanStockBrokerDailyConcentration' AND EXISTS(
 SELECT 1 FROM job_attempt_history h WHERE h.item_id=i.id AND (h.state='no_data' OR h.message LIKE '%目標日期%'))))
 FOR UPDATE OF i SKIP LOCKED
 ), changed AS (
 UPDATE job_items i SET state=p.state,message=p.message,retry_kind='',finished_at=now(),lease_until=NULL,execution_id=NULL
 FROM proven p WHERE i.id=p.id RETURNING i.*,p.prior,p.prior_message
 ), history AS (
 INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count)
 SELECT job_id,id,attempts,prior,prior_message,row_count FROM changed
 ), coverage_update AS (
 UPDATE coverage c SET status=i.state,message=i.message,checked_at=now() FROM changed i WHERE c.source='finmind'
 AND (c.dataset,c.symbol,c.start_date,c.end_date)=(i.dataset,i.symbol,i.start_date,i.end_date)
 AND c.status IN ('pending','no_data','source_missing','failed')
 )
 SELECT DISTINCT job_id FROM changed`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil || len(ids) == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `WITH counts AS (
 SELECT job_id,count(*) FILTER(WHERE state NOT IN ('pending','running')) done,
 count(*) FILTER(WHERE state='failed') failed,count(*) FILTER(WHERE state IN ('failed','unavailable')) errors,
 count(*) FILTER(WHERE state IN ('pending','running')) unfinished,
 min(CASE WHEN state='pending' THEN next_run WHEN state='running' THEN lease_until END) wake
 FROM job_items WHERE job_id=ANY($1) GROUP BY job_id
 ), updated AS (
 UPDATE jobs j SET state=CASE WHEN c.unfinished=0 THEN CASE WHEN c.errors>0 THEN 'completed_with_errors' ELSE 'completed' END
 WHEN c.wake>now() THEN 'waiting' ELSE 'queued' END,done=c.done,failed=c.failed,next_run=coalesce(c.wake,j.next_run),
 message=CASE WHEN c.unfinished=0 THEN '核對完成，已依成交與掛牌紀錄結案' ELSE '已核對交易狀態，剩餘缺項依排程續跑' END,
 report=CASE WHEN c.unfinished=0 THEN (SELECT jsonb_agg(to_jsonb(t) ORDER BY dataset,status) FROM
 (SELECT dataset,state AS status,count(*) items,sum(row_count) AS rows FROM job_items WHERE job_id=j.id GROUP BY dataset,state)t) ELSE j.report END,
 updated_at=now() FROM counts c WHERE j.id=c.job_id RETURNING j.id,j.state,j.next_run,j.updated_at
 )
 UPDATE dataset_schedule_runs r SET state=j.state,checked_at=now(),
 finished_at=CASE WHEN j.state IN ('completed','completed_with_errors') THEN j.updated_at END,
 next_retry=CASE WHEN j.state IN ('queued','waiting') THEN j.next_run END FROM updated j WHERE r.job_id=j.id`, ids)
		return err
	})
}
