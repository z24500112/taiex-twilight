\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(7712349);
CREATE TEMP TABLE repair_targets(dataset text,date date,PRIMARY KEY(dataset,date));
INSERT INTO repair_targets VALUES
('emerging_prices','2026-11-13'),
('institutions','2021-10-04'),
('institutions','2021-10-05'),
('institutions','2021-10-06'),
('institutions','2021-10-07'),
('institutions','2021-10-08'),
('institutions','2021-10-12'),
('institutions','2021-10-13'),
('institutions','2021-10-14'),
('institutions','2021-10-15'),
('institutions','2021-10-18'),
('institutions','2021-10-19'),
('institutions','2021-10-20'),
('institutions','2021-10-21'),
('institutions','2021-10-22'),
('institutions','2021-10-25'),
('institutions','2021-10-26'),
('institutions','2021-10-27'),
('institutions','2021-10-28'),
('institutions','2021-10-29'),
('institutions','2021-11-01'),
('institutions','2021-11-02'),
('institutions','2021-11-03'),
('institutions','2021-11-04'),
('institutions','2021-11-05'),
('institutions','2026-11-09'),
('institutions','2026-11-10'),
('institutions','2026-11-11'),
('institutions','2026-11-12'),
('institutions','2026-11-13'),
('prices','2021-10-04'),
('prices','2021-10-05'),
('prices','2021-10-06'),
('prices','2021-10-07'),
('prices','2021-10-08'),
('prices','2021-10-12'),
('prices','2021-10-13'),
('prices','2021-10-14'),
('prices','2021-10-15'),
('prices','2021-10-18'),
('prices','2021-10-19'),
('prices','2021-10-20'),
('prices','2021-10-21'),
('prices','2021-10-26'),
('prices','2021-10-27'),
('prices','2021-10-28'),
('prices','2021-10-29'),
('prices','2021-11-01'),
('prices','2021-11-02'),
('prices','2021-11-03'),
('prices','2021-11-04'),
('prices','2021-11-05'),
('prices','2026-11-11'),
('prices','2026-11-12'),
('prices','2026-11-13');
CREATE TEMP TABLE repair_job AS
 SELECT id FROM jobs WHERE params->>'request'='chip-five-year-20261115' AND kind='official';
WITH created AS (
 INSERT INTO jobs(kind,params,checkpoint,message)
 SELECT 'official','{"purpose":"history-gaps","request":"chip-five-year-20261115","start":"2021-10-04","end":"2026-11-13"}', '{"prepared":true}','五年籌碼回測：官方交叉核對尚未確認的價量與法人缺口'
 WHERE NOT EXISTS(SELECT 1 FROM repair_job) RETURNING id
) INSERT INTO repair_job SELECT id FROM created;
INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT j.id,t.dataset,t.date,t.date FROM repair_job j CROSS JOIN repair_targets t ON CONFLICT DO NOTHING;
UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=jobs.id) WHERE id IN (SELECT id FROM repair_job);
SELECT id,total FROM jobs WHERE id IN (SELECT id FROM repair_job);
COMMIT;