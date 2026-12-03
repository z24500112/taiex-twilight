\set ON_ERROR_STOP on
BEGIN;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'official','{"purpose":"history-gaps","audit":"20261107-recovered-master-shares","start":"2023-10-26","end":"2024-03-29"}',
 '{"prepared":true}',0,'核對補建歷史興櫃標的的發行股數'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'audit'='20261107-recovered-master-shares');
INSERT INTO job_items(job_id,dataset,start_date,end_date)
SELECT j.id,'shares',d.date,d.date FROM jobs j
CROSS JOIN(SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN '2023-10-26' AND '2024-03-29')d
WHERE j.params->>'audit'='20261107-recovered-master-shares'
AND EXISTS(SELECT 1 FROM instruments i WHERE i.listed_on<=d.date AND i.delisted_on>d.date
AND EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=i.symbol AND e.source='tpex-historical-master-audit')
AND NOT EXISTS(SELECT 1 FROM shares s WHERE s.symbol=i.symbol AND s.date=d.date))
ON CONFLICT DO NOTHING;
UPDATE jobs j SET total=(SELECT count(*) FROM job_items WHERE job_id=j.id)
WHERE j.params->>'audit'='20261107-recovered-master-shares';
SELECT jsonb_build_object('id',id,'total',total) FROM jobs WHERE params->>'audit'='20261107-recovered-master-shares';
COMMIT;
