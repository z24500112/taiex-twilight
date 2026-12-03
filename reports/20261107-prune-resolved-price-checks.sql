\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE remaining_price_dates AS
SELECT DISTINCT d.date FROM instruments i
JOIN LATERAL(SELECT min(date) first_price FROM prices WHERE symbol=i.symbol)p0 ON true
JOIN (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN '2021-11-07' AND '2026-11-06')d
ON d.date>=greatest('2021-11-07'::date,least(i.listed_on,p0.first_price)) AND d.date<coalesce(i.delisted_on,'2999-12-31')
LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date
WHERE i.market IN('twse','tpex') AND p.symbol IS NULL
AND NOT EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=i.symbol AND e.kind='suspension'
 AND e.start_date<=d.date AND (e.resume_date IS NULL OR e.resume_date>d.date));
CREATE TEMP TABLE resolved_price_tasks AS
WITH changed AS(UPDATE job_items ji SET state='fetched',row_count=0,
message='待補行情已由具日期的官方交易事件或現存行情解釋，無須重複下載'
WHERE job_id=3430 AND dataset='prices' AND state='pending'
AND NOT EXISTS(SELECT 1 FROM remaining_price_dates d WHERE d.date=ji.start_date)
RETURNING id,start_date,message) SELECT * FROM changed;
UPDATE jobs SET done=(SELECT count(*) FROM job_items WHERE job_id=3430 AND state NOT IN('pending','running')) WHERE id=3430;
SELECT jsonb_pretty(jsonb_build_object('resolved_tasks',(SELECT count(*) FROM resolved_price_tasks),'remaining_price_dates',(SELECT count(*) FROM remaining_price_dates),'items',(SELECT jsonb_agg(r) FROM resolved_price_tasks r)));
COMMIT;
