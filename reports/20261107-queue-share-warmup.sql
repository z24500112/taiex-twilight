\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE warmup_dates AS
 SELECT date FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date<'2021-11-07' ORDER BY date DESC LIMIT 60)d;
DO $guard$ BEGIN
 IF (SELECT count(*) FROM warmup_dates)<>60 THEN RAISE EXCEPTION 'Incomplete warmup calendar'; END IF;
 IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=3430 AND state IN('running','queued','waiting'))
 THEN RAISE EXCEPTION 'History repair job is not active'; END IF;
END $guard$;
CREATE TEMP TABLE added_warmup AS WITH inserted AS(
 INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT 3430,'shares',date,date FROM warmup_dates ON CONFLICT DO NOTHING RETURNING id
) SELECT * FROM inserted;
UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=3430),
 params=params||jsonb_build_object('share_warmup_start',(SELECT min(date) FROM warmup_dates),'share_warmup_days',60)
WHERE id=3430;
SELECT jsonb_build_object('added',(SELECT count(*) FROM added_warmup),'earliest',(SELECT min(date) FROM warmup_dates),'latest',(SELECT max(date) FROM warmup_dates));
COMMIT;
