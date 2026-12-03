-- Consolidate only never-started activity copies created by overlapping initial
-- history and daily rechecks. Preserve the original item and the audit trail.
WITH duplicates AS (
 SELECT i.id, min(i.id) OVER (PARTITION BY i.symbol,i.dataset,i.start_date,i.end_date) AS canonical
 FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE i.dataset='taiex_activity' AND i.state='pending' AND i.attempts=0
 AND j.kind='market_data' AND j.state IN ('queued','waiting','running')
 AND j.resolved_at IS NULL
)
UPDATE job_items i SET state='completed',finished_at=now(),lease_until=NULL,
 message='已合併至既有市場量額回補項目 #'||d.canonical
FROM duplicates d WHERE i.id=d.id AND d.id<>d.canonical;

UPDATE jobs j SET state='completed',done=total,failed=0,updated_at=now(),
 resolved_at=now(),resolution='重疊市場量額排程已沿用既有回補項目；實際資料狀態由原工作維護',
 message='已合併至既有市場量額回補工作'
WHERE j.kind='market_data' AND j.resolved_at IS NULL
 AND EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id)
 AND NOT EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND (i.dataset<>'taiex_activity' OR i.message NOT LIKE '已合併至既有市場量額回補項目 #%'));
