\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(7712312);
CREATE TEMP TABLE repair_days ON COMMIT DROP AS
 SELECT DISTINCT date FROM calendar WHERE is_open AND date<='2026-11-13' ORDER BY date DESC LIMIT 30;
DO $$ BEGIN IF (SELECT count(*) FROM repair_days)<>30 THEN RAISE EXCEPTION 'Expected 30 market sessions'; END IF; END $$;
CREATE TEMP TABLE repair_targets ON COMMIT DROP AS SELECT DISTINCT symbol FROM broker_branch_days;
CREATE TEMP TABLE repair_job ON COMMIT DROP AS
 SELECT id FROM jobs WHERE kind='datasets' AND params->>'purpose'='chip30-window-repair' AND params->>'end'='2026-11-13' ORDER BY id LIMIT 1;
WITH created AS (
 INSERT INTO jobs(kind,params,checkpoint,message)
 SELECT 'datasets',jsonb_build_object('purpose','chip30-window-repair','start',(SELECT min(date)::text FROM repair_days),'end','2026-11-13','datasets',jsonb_build_array('TaiwanStockTradingDailyReport'),'symbols',(SELECT jsonb_agg(symbol ORDER BY symbol) FROM repair_targets)),
 '{"prepared":true}'::jsonb,'補齊已追蹤標的近30交易日分點明細：僅下載缺日，保留既有歷史'
 WHERE NOT EXISTS(SELECT 1 FROM repair_job) RETURNING id
) INSERT INTO repair_job SELECT id FROM created;
INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT j.id,t.symbol,'TaiwanStockTradingDailyReport',d.date,d.date FROM repair_job j CROSS JOIN repair_targets t CROSS JOIN repair_days d
 WHERE NOT EXISTS(SELECT 1 FROM broker_branch_days b WHERE b.symbol=t.symbol AND b.date=d.date)
 ORDER BY d.date DESC,CASE WHEN t.symbol IN ('3324','6182','2330') THEN 0 ELSE 1 END,t.symbol
 ON CONFLICT DO NOTHING;
UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=jobs.id) WHERE id IN(SELECT id FROM repair_job);
SELECT id,state,total,params->>'start' start,params->>'end' end FROM jobs WHERE id IN(SELECT id FROM repair_job);
COMMIT;
