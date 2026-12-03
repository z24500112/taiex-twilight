-- Friday is a report bucket, not necessarily the provider's observation date.
-- Recheck six observed non-Friday boundaries from the original repair jobs.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{"purpose":"holding-week-boundaries-20261107","start":"2021-11-07","end":"2026-11-06","symbols":["2025","6864","6865","6873","7578","8492"]}',
'{"prepared":true}',6,'核對持股分級週三／週四／週六發布造成的首尾查詢邊界'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='holding-week-boundaries-20261107');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,'TaiwanStockHoldingSharesPer',p.symbol,p.start_date::date,p.end_date::date
FROM(VALUES ('2025','2025-02-03','2025-02-09'),
('6864','2021-12-27','2022-01-02'),('6865','2021-12-27','2022-01-02'),
('6873','2021-12-27','2022-01-02'),('7578','2022-05-30','2022-06-05'),
('8492','2023-03-20','2023-03-26'))p(symbol,start_date,end_date)
CROSS JOIN jobs j WHERE j.params->>'purpose'='holding-week-boundaries-20261107'
ON CONFLICT DO NOTHING;
SELECT jsonb_build_object('id',id,'total',total) FROM jobs
WHERE params->>'purpose'='holding-week-boundaries-20261107';
COMMIT;
