-- Read-only coverage audit. A recorded day does not imply every minute is complete.
WITH scope(product,resolution,dataset) AS (VALUES
 ('TAIEX','day','index_daily'),('TPEX','day','index_daily'),('TX','day','future_daily'),
 ('TAIEX','1','taiex_minute'),('TPEX','1','tpex_minute'),('TX','1','future_minute')),
 expected AS(SELECT s.*,c.date FROM scope s CROSS JOIN market_calendar c WHERE c.is_open
 AND c.date BETWEEN CASE WHEN s.resolution='day' THEN (current_date-interval '5 years')::date ELSE current_date-90 END AND current_date-1),
 actual AS(SELECT product,resolution,count(*) bars,count(DISTINCT trading_date) dates,min(trading_date) first_date,max(trading_date) last_date FROM market_bars WHERE source_kind='official' GROUP BY 1,2),
 coverage AS(SELECT e.product,e.resolution,count(*) expected_days,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM market_bars b WHERE b.product=e.product AND b.resolution=e.resolution AND b.trading_date=e.date AND b.source_kind='official')) available_days,
 coalesce(jsonb_agg(e.date ORDER BY e.date) FILTER(WHERE NOT EXISTS(SELECT 1 FROM market_bars b WHERE b.product=e.product AND b.resolution=e.resolution AND b.trading_date=e.date AND b.source_kind='official')),'[]'::jsonb) missing_dates
 FROM expected e GROUP BY 1,2)
SELECT jsonb_build_object('generated_at',now(),'coverage',(SELECT jsonb_agg(to_jsonb(c)||coalesce(to_jsonb(a)-'product'-'resolution','{}'::jsonb)) FROM coverage c LEFT JOIN actual a USING(product,resolution)),
 'gaps',(SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY query_date DESC),'[]'::jsonb) FROM market_completeness m WHERE state NOT IN ('complete','closed')),
 'jobs',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'purpose',params->>'purpose','state',state,'done',done,'total',total,'failed',failed,'message',message,'next_run',next_run) ORDER BY id),'[]'::jsonb) FROM jobs WHERE kind='market_data'),
 'pending_work',(SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) FROM(SELECT i.dataset,i.state,count(*) items,count(*) FILTER(WHERE attempts>0) attempted FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE j.kind='market_data' GROUP BY i.dataset,i.state)t));
