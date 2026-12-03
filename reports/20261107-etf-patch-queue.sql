\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(7712304);
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{"purpose":"main-window","audit":"20261107-etf-patch","start":"2026-06-26","end":"2026-11-06","symbols":["00985D"]}',
'{"prepared":true}',4,'五年查核：主動式 ETF 個別缺日補查'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'audit'='20261107-etf-patch');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,ds,'00985D',d,d FROM jobs j CROSS JOIN (VALUES ('TaiwanStockActiveETFHolding'),('TaiwanStockActiveETFHoldingChange'))x(ds)
CROSS JOIN(VALUES('2026-06-26'::date),('2026-11-06'::date))t(d)
WHERE j.params->>'audit'='20261107-etf-patch' ON CONFLICT DO NOTHING;
COMMIT;
SELECT id,state,total FROM jobs WHERE params->>'audit'='20261107-etf-patch';
