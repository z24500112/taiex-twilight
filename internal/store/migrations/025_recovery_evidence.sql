ALTER TABLE jobs ADD COLUMN resolved_at timestamptz;
ALTER TABLE jobs ADD COLUMN resolution text NOT NULL DEFAULT '';
ALTER TABLE job_items ADD COLUMN retry_kind text NOT NULL DEFAULT '';
CREATE TABLE job_attempt_history (
 id bigserial PRIMARY KEY, job_id bigint NOT NULL REFERENCES jobs(id),
 item_id bigint NOT NULL REFERENCES job_items(id), attempt integer NOT NULL,
 state text NOT NULL, message text NOT NULL, row_count integer NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_attempt_history_job ON job_attempt_history(job_id,id DESC);

-- Compare the SAME trading scope. A collected cumulative total is independent
-- of the delayed observation's minute; positive deltas are not trade timestamps.
-- The prefix must reach beyond the gap, and may not reach past its observation.
CREATE FUNCTION stock_gap_volume_verified(sym text, day date, sess text, gap_end timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
 WITH minutes AS MATERIALIZED (
  SELECT minute,session,volume FROM official_minutes WHERE symbol=sym AND date=day
 ), prefix AS (
  SELECT minute,sum(volume) OVER(ORDER BY minute) total FROM minutes WHERE session=sess
 ) SELECT sess='regular'
 AND EXISTS(SELECT 1 FROM official_minute_days d WHERE d.symbol=sym AND d.date=day
  AND d.row_count=(SELECT count(*) FROM minutes) AND d.row_count>0)
 AND NOT EXISTS(SELECT 1 FROM minutes WHERE volume IS NULL OR volume<0)
 AND (
  EXISTS(SELECT 1 FROM sampled_minutes s JOIN prefix p ON p.total=s.last_total
    AND p.minute<=s.minute AND p.minute>=gap_end-interval '1 minute'
   WHERE s.symbol=sym AND s.date=day AND s.session=sess
    AND s.minute>=gap_end AND s.last_total>0)
  OR EXISTS(SELECT 1 FROM prices p WHERE p.symbol=sym AND p.date=day
    AND p.market='emerging' AND p.volume>0
    AND p.volume=(SELECT sum(volume) FROM minutes))
 )
$$;

-- Futures use single-sided volume on both sides, the same contract, session
-- and trading date. A sparse far-month series is not itself a data failure.
CREATE FUNCTION market_session_volume_verified(sym text, month text, day date, sess text)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT sym='TX' AND EXISTS(
  SELECT 1 FROM market_bars d WHERE d.product=sym AND d.contract=month
   AND d.trading_date=day AND d.session=sess AND d.resolution='day' AND d.source_kind='official'
   AND (d.payload->>'volume')::numeric>0
   AND (d.payload->>'volume')::numeric=(SELECT sum((m.payload->>'volume')::numeric)
    FROM market_bars m WHERE m.product=sym AND m.contract=month AND m.trading_date=day
     AND m.session=sess AND m.resolution='1' AND m.source_kind='official')
   AND NOT EXISTS(SELECT 1 FROM market_bars m WHERE m.product=sym AND m.contract=month
    AND m.trading_date=day AND m.session=sess AND m.resolution='1' AND m.source_kind='official'
    AND (m.payload->>'volume' IS NULL OR (m.payload->>'volume')::numeric<0)))
$$;

-- Preserve the pre-fix failures before any worker re-evaluates them.
INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count)
SELECT i.job_id,i.id,i.attempts,i.state,i.message,i.row_count FROM job_items i JOIN jobs j ON j.id=i.job_id
WHERE j.state='completed_with_errors' AND i.state='failed'
 AND i.dataset IN ('TaiwanStockKBar','future_minute','taiex_minute','tpex_minute');

-- Convert only known successful-but-sparse responses, never transport/auth
-- failures. Deduplicate their old attempts by exact stock/dataset/date range.
CREATE TEMP TABLE legacy_minute_failures ON COMMIT DROP AS
 SELECT i.id,i.job_id,max(i.id) OVER(PARTITION BY i.symbol,i.dataset,i.start_date,i.end_date) latest
 FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE j.state='completed_with_errors' AND i.state='failed' AND i.row_count>0
 AND ((i.dataset='TaiwanStockKBar' AND i.message='來源仍缺資料，保留缺口並等待後續修訂')
 OR (i.dataset IN ('future_minute','taiex_minute','tpex_minute') AND i.message LIKE '已保存 % 根正式 K 棒，缺少 % 個分鐘區間'));
UPDATE job_items i SET state=CASE WHEN x.id=x.latest THEN 'pending' ELSE 'superseded' END,
 retry_kind=CASE WHEN x.id=x.latest THEN 'source_missing' ELSE '' END,
 message=CASE WHEN x.id=x.latest THEN '來源資料尚待核對，沿用原工作檢查修訂' ELSE '同一資料缺口已由較新的工作接續；原失敗紀錄保留於重試歷程' END,
 next_run=now()+interval '5 minutes',lease_until=NULL,execution_id=NULL
 FROM legacy_minute_failures x WHERE i.id=x.id;
UPDATE jobs j SET state='waiting',resolved_at=NULL,resolution='',
 done=(SELECT count(*) FROM job_items i WHERE i.job_id=j.id AND i.state NOT IN ('pending','running')),
 failed=(SELECT count(*) FROM job_items i WHERE i.job_id=j.id AND i.state='failed'),
 next_run=now()+interval '5 minutes',message='來源資料尚待核對，沿用原工作；歷史嘗試已保存',updated_at=now()
 WHERE j.id IN(SELECT job_id FROM legacy_minute_failures) AND EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND i.state='pending');
UPDATE jobs j SET resolved_at=now(),resolution='重複缺口已合併至較新的持續補抓工作，原始失敗保留於重試歷程'
 WHERE j.id IN(SELECT job_id FROM legacy_minute_failures) AND j.state='completed_with_errors'
 AND NOT EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND i.state IN ('failed','unavailable'));
