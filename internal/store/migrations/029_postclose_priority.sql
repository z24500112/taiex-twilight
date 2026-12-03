CREATE TABLE postclose_days (
    day date PRIMARY KEY,
    starts_at timestamptz NOT NULL,
    finished_at timestamptz
);
CREATE INDEX postclose_open_days ON postclose_days(starts_at) WHERE finished_at IS NULL;

CREATE TABLE postclose_releases (
    day date NOT NULL REFERENCES postclose_days(day),
    source text NOT NULL,
    dataset text NOT NULL,
    name text NOT NULL,
    due_at timestamptz NOT NULL,
    dispatched_at timestamptz,
    PRIMARY KEY(day,source,dataset)
);

-- Shared jobs can also contain years of unrelated history. Grant only the requested item range.
CREATE TABLE postclose_shared_items (
    day date NOT NULL,
    source text NOT NULL,
    dataset text NOT NULL,
    job_id bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    symbol text NOT NULL,
    item_dataset text NOT NULL,
    item_day date NOT NULL,
    exact_item_id bigint REFERENCES job_items(id) ON DELETE CASCADE,
    PRIMARY KEY(day,source,dataset,job_id,symbol,item_dataset,item_day)
);
CREATE INDEX postclose_pending_scope ON job_items(dataset,symbol,start_date,end_date,job_id) WHERE state IN ('pending','running');
CREATE INDEX postclose_shared_job ON postclose_shared_items(job_id);
CREATE INDEX jobs_daily_end ON jobs((params->>'end')) WHERE kind='daily' OR params->>'purpose'='chip-market-daily';

CREATE VIEW postclose_work AS
WITH releases AS MATERIALIZED (
 SELECT r.* FROM postclose_releases r JOIN postclose_days d USING(day) WHERE d.finished_at IS NULL
), whole AS (
 SELECT r.day,r.source,r.dataset,s.job_id FROM releases r
 JOIN dataset_schedule_runs s ON s.target_date=r.day AND s.dataset=r.dataset
 WHERE r.source='stock' AND s.job_id IS NOT NULL
 UNION ALL
 SELECT r.day,r.source,r.dataset,m.job_id FROM releases r
 JOIN market_schedule_runs m ON m.date=r.day AND m.dataset=r.dataset
 JOIN jobs j ON j.id=m.job_id AND j.params->>'purpose'=m.dataset AND j.params->>'end'=r.day::text WHERE r.source='market'
 UNION ALL
 SELECT r.day,r.source,r.dataset,j.id FROM releases r JOIN jobs root
 ON root.kind='daily' AND root.params->>'end'=r.day::text
 JOIN jobs j ON j.pipeline_id=root.id OR j.id=root.id WHERE r.source='pipeline'
 UNION ALL
 SELECT r.day,r.source,r.dataset,j.id FROM releases r JOIN jobs j
 ON j.params->>'purpose'='chip-market-daily' AND j.params->>'end'=r.day::text WHERE r.source='chips'
)
SELECT w.day,w.source,w.dataset,w.job_id,NULL::bigint item_id,j.state,j.next_run,j.stage
FROM whole w JOIN jobs j ON j.id=w.job_id
UNION ALL
SELECT r.day,r.source,r.dataset,j.id,coalesce(i.id,0),
 CASE WHEN i.state IN ('failed','unavailable','no_data') THEN 'completed_with_errors'
      WHEN i.state IS NOT NULL AND i.state NOT IN ('pending','running') THEN 'completed'
      WHEN j.state IN ('paused','needs_input','completed','completed_with_errors') THEN j.state
      WHEN i.id IS NULL AND j.checkpoint->>'prepared'='true' THEN 'completed_with_errors'
      WHEN i.state='running' THEN 'running'
      WHEN i.next_run>now() THEN 'waiting' ELSE 'queued' END,
 coalesce(i.next_run,j.next_run),j.stage
FROM releases r JOIN postclose_shared_items s USING(day,source,dataset)
JOIN jobs j ON j.id=s.job_id LEFT JOIN job_items i ON i.job_id=j.id AND i.symbol=s.symbol
 AND i.dataset=s.item_dataset AND s.item_day BETWEEN i.start_date AND i.end_date AND (s.exact_item_id IS NULL OR i.id=s.exact_item_id);

CREATE VIEW postclose_release_status AS
WITH work AS MATERIALIZED (SELECT * FROM postclose_work)
SELECT r.day,r.source,r.dataset,r.name,r.due_at,
 CASE WHEN bool_or(w.state='needs_input') THEN 'needs_input'
      WHEN bool_or(w.state='paused') THEN 'paused'
      WHEN bool_or(w.state='running') THEN 'running'
      WHEN bool_or(w.state='queued') THEN 'queued'
      WHEN bool_or(w.state='waiting') THEN 'waiting'
      WHEN r.source='pipeline' AND count(*) FILTER(WHERE w.stage='quality')=0 AND NOT EXISTS(
           SELECT 1 FROM jobs root WHERE root.kind='daily' AND root.params->>'end'=r.day::text AND root.checkpoint->>'closed_session'='true') THEN 'scheduled'
      WHEN r.source='stock' AND s.state IS DISTINCT FROM 'completed' AND s.state IS DISTINCT FROM 'completed_with_errors' THEN coalesce(s.state,'scheduled')
      WHEN r.source='market' AND m.job_id IS NULL THEN 'scheduled'
      WHEN r.source='minute' AND r.due_at<=now() AND r.dispatched_at IS NULL AND NOT EXISTS(SELECT 1 FROM providers WHERE id='finmind' AND enabled AND sponsor_verified) THEN 'needs_input'
      WHEN r.source IN ('minute','chips') AND r.dispatched_at IS NULL THEN 'scheduled'
      WHEN bool_or(w.state='completed_with_errors') OR s.state='completed_with_errors' THEN 'completed_with_errors'
      ELSE 'completed' END state,
 min(w.next_run) FILTER(WHERE w.state='waiting') next_retry
FROM postclose_releases r JOIN postclose_days d USING(day)
LEFT JOIN work w USING(day,source,dataset)
LEFT JOIN dataset_schedule_runs s ON r.source='stock' AND s.dataset=r.dataset AND s.target_date=r.day
LEFT JOIN market_schedule_runs m ON r.source='market' AND m.dataset=r.dataset AND m.date=r.day
WHERE d.finished_at IS NULL
GROUP BY r.day,r.source,r.dataset,r.name,r.due_at,r.dispatched_at,s.state,m.job_id;
