-- A deferred item keeps its ID, attempts and lease history after the daily first pass.
CREATE INDEX job_items_deferred ON job_items(job_id,id)
 WHERE state IN ('pending','running') AND retry_kind IN ('source_missing','publication','calculation');
CREATE INDEX analysis_item_pending_symbol ON job_items(symbol,end_date,job_id)
 WHERE dataset='analysis' AND state IN ('pending','running');

CREATE FUNCTION first_pass_deferred(parent bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM job_items WHERE job_id=parent AND state IN ('pending','running')
 AND retry_kind IN ('source_missing','publication','calculation'))
 AND NOT EXISTS(SELECT 1 FROM job_items WHERE job_id=parent AND state IN ('pending','running')
 AND retry_kind NOT IN ('source_missing','publication','calculation'))
$$;

CREATE TABLE postclose_gap_owners (
 dataset text NOT NULL,symbol text NOT NULL,start_date date NOT NULL,end_date date NOT NULL,
 item_id bigint NOT NULL REFERENCES job_items(id) ON DELETE CASCADE,
 PRIMARY KEY(dataset,symbol,start_date,end_date)
);
CREATE FUNCTION claim_postclose_gap(target job_items, scope_start date) RETURNS boolean LANGUAGE sql VOLATILE AS $$
 WITH owner AS (
 INSERT INTO postclose_gap_owners VALUES(target.dataset,target.symbol,scope_start,target.end_date,target.id)
 ON CONFLICT(dataset,symbol,start_date,end_date) DO UPDATE SET item_id=excluded.item_id
 WHERE postclose_gap_owners.item_id=excluded.item_id OR NOT EXISTS(
 SELECT 1 FROM job_items i WHERE i.id=postclose_gap_owners.item_id AND i.state IN ('pending','running'))
 RETURNING item_id)
 SELECT EXISTS(SELECT 1 FROM owner)
$$;

CREATE FUNCTION postclose_gap_evidence(ds text,sym text,day date) RETURNS text LANGUAGE sql STABLE AS $$
 SELECT CASE
 WHEN EXISTS(SELECT 1 FROM market_holidays WHERE date=day) OR EXISTS(SELECT 1 FROM calendar WHERE date=day AND market='all' AND NOT is_open)
 OR EXISTS(SELECT 1 FROM instruments WHERE symbol=sym AND (listed_on>day OR delisted_on<day)) THEN 'skipped'
 WHEN ds='TaiwanStockBrokerDailyConcentration' AND EXISTS(SELECT 1 FROM effective_broker_daily WHERE symbol=sym AND date=day AND confirmed_no_trades) THEN 'no_trades'
 WHEN ds='TaiwanStockBrokerDailyConcentration' AND EXISTS(SELECT 1 FROM broker_daily WHERE symbol=sym AND date=day AND top_buy IS NOT NULL AND top_sell IS NOT NULL) THEN 'fetched'
 WHEN ds='TaiwanStockPrice' AND EXISTS(SELECT 1 FROM prices WHERE symbol=sym AND date=day AND volume IS NOT NULL) THEN 'fetched'
 WHEN ds='TaiwanStockInstitutionalInvestorsBuySell' AND EXISTS(SELECT 1 FROM institutional WHERE symbol=sym AND date=day AND trust_buy IS NOT NULL AND trust_sell IS NOT NULL AND foreign_buy IS NOT NULL AND foreign_sell IS NOT NULL AND dealer_buy IS NOT NULL AND dealer_sell IS NOT NULL) THEN 'fetched'
 WHEN ds='TaiwanStockShareholding' AND EXISTS(SELECT 1 FROM dataset_records WHERE dataset=ds AND symbol=sym AND date=day) THEN 'fetched'
 WHEN ds='TaiwanStockTradingDailyReport' AND EXISTS(SELECT 1 FROM broker_branch_days WHERE symbol=sym AND date=day) THEN 'fetched'
 WHEN ds NOT IN ('TaiwanStockTradingDailyReport','TaiwanStockBrokerDailyConcentration','TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockShareholding') AND sym<>'' AND EXISTS(SELECT 1 FROM dataset_records WHERE dataset=ds AND symbol=sym AND date=day) THEN 'fetched'
 ELSE '' END
$$;

CREATE TABLE postclose_gap_scan (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),after_item bigint NOT NULL,through_item bigint NOT NULL);
INSERT INTO postclose_gap_scan SELECT true,0,coalesce(max(id),0) FROM job_items;

-- The calendar records completion of the first pass; the actual item stays claimable for repair.
CREATE OR REPLACE VIEW postclose_release_status AS
WITH work AS MATERIALIZED (
 SELECT w.day,w.source,w.dataset,w.stage,w.next_run,
 CASE WHEN w.state IN ('queued','running','waiting') AND
 (CASE WHEN w.item_id IS NULL THEN first_pass_deferred(w.job_id) ELSE EXISTS(
 SELECT 1 FROM job_items i WHERE i.id=w.item_id AND i.retry_kind IN ('source_missing','publication','calculation')) END)
 THEN 'deferred' ELSE w.state END AS state
 FROM postclose_work w)
SELECT r.day,r.source,r.dataset,r.name,r.due_at,
 CASE WHEN bool_or(w.state='needs_input') THEN 'needs_input'
      WHEN bool_or(w.state='paused') THEN 'paused'
      WHEN bool_or(w.state='running') THEN 'running'
      WHEN bool_or(w.state='queued') THEN 'queued'
      WHEN bool_or(w.state='waiting') THEN 'waiting'
      WHEN r.source='pipeline' AND count(*) FILTER(WHERE w.stage='quality')=0 AND NOT EXISTS(
           SELECT 1 FROM jobs root WHERE root.kind='daily' AND root.params->>'end'=r.day::text AND root.checkpoint->>'closed_session'='true') THEN 'scheduled'
      WHEN bool_or(w.state='deferred') AND r.source<>'pipeline' THEN 'completed_with_errors'
      WHEN r.source='stock' AND s.state IS DISTINCT FROM 'completed' AND s.state IS DISTINCT FROM 'completed_with_errors' THEN coalesce(s.state,'scheduled')
      WHEN r.source='market' AND m.job_id IS NULL THEN 'scheduled'
      WHEN r.source='minute' AND r.due_at<=now() AND r.dispatched_at IS NULL AND NOT EXISTS(SELECT 1 FROM providers WHERE id='finmind' AND enabled AND sponsor_verified) THEN 'needs_input'
      WHEN r.source IN ('minute','chips') AND r.dispatched_at IS NULL THEN 'scheduled'
      WHEN bool_or(w.state IN ('completed_with_errors','deferred')) OR s.state='completed_with_errors' THEN 'completed_with_errors'
      ELSE 'completed' END state,
 min(w.next_run) FILTER(WHERE w.state='waiting') next_retry
FROM postclose_releases r JOIN postclose_days d USING(day)
LEFT JOIN work w USING(day,source,dataset)
LEFT JOIN dataset_schedule_runs s ON r.source='stock' AND s.dataset=r.dataset AND s.target_date=r.day
LEFT JOIN market_schedule_runs m ON r.source='market' AND m.dataset=r.dataset AND m.date=r.day
WHERE d.finished_at IS NULL
GROUP BY r.day,r.source,r.dataset,r.name,r.due_at,r.dispatched_at,s.state,m.job_id;
