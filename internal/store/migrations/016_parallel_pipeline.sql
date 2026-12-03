ALTER TABLE jobs ADD COLUMN pipeline_id bigint REFERENCES jobs(id);
ALTER TABLE jobs ADD COLUMN stage text NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN started_at timestamptz;
ALTER TABLE jobs ADD COLUMN parallelism integer NOT NULL DEFAULT 1;
CREATE TABLE source_request_budget(source text PRIMARY KEY,next_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE job_dependencies (
 job_id bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 prerequisite_id bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 PRIMARY KEY(job_id,prerequisite_id), CHECK(job_id<>prerequisite_id)
);
CREATE INDEX jobs_pipeline ON jobs(pipeline_id,stage);
ALTER TABLE job_items ADD COLUMN lease_until timestamptz;
ALTER TABLE job_items ADD COLUMN execution_id text;
ALTER TABLE job_items ADD COLUMN started_at timestamptz;
ALTER TABLE job_items ADD COLUMN finished_at timestamptz;
ALTER TABLE job_items ADD COLUMN next_run timestamptz NOT NULL DEFAULT now();
ALTER TABLE job_items ADD COLUMN fetch_ms bigint NOT NULL DEFAULT 0;
ALTER TABLE job_items ADD COLUMN save_ms bigint NOT NULL DEFAULT 0;
CREATE INDEX job_items_claim ON job_items(job_id,next_run,id) WHERE state IN ('pending','running');
-- Only the stopped legacy data worker owns these items. Research jobs keep their own leases.
UPDATE job_items SET state='pending' WHERE state='running' AND job_id IN
 (SELECT id FROM jobs WHERE kind NOT IN ('backtest','screening'));
UPDATE jobs SET state='queued',lease_until=NULL WHERE state='running' AND kind NOT IN ('backtest','screening');
-- Adopt unfinished daily runs without discarding any existing item checkpoint.
UPDATE jobs SET pipeline_id=id,stage='core' WHERE kind='daily' AND (state NOT IN ('completed','completed_with_errors') OR id=(SELECT max(id) FROM jobs WHERE kind='daily') OR EXISTS(SELECT 1 FROM jobs o WHERE o.kind='official' AND o.message='每日官方整批更新' AND o.state NOT IN ('completed','completed_with_errors') AND o.created_at BETWEEN jobs.created_at AND jobs.created_at+interval '10 minutes'));
WITH owners AS (
 SELECT o.id,(SELECT d.id FROM jobs d WHERE d.kind='daily' AND d.pipeline_id=d.id
 AND o.created_at BETWEEN d.created_at AND d.created_at+interval '10 minutes'
 AND o.params->>'end' BETWEEN d.params->>'start' AND d.params->>'end'
 ORDER BY d.id DESC LIMIT 1) root
 FROM jobs o WHERE o.kind='official' AND o.message IN ('每日官方整批更新','官方補缺與交叉核對完成') AND o.pipeline_id IS NULL
)
UPDATE jobs j SET pipeline_id=o.root,stage='core' FROM owners o WHERE j.id=o.id AND o.root IS NOT NULL;
INSERT INTO job_dependencies(job_id,prerequisite_id)
 SELECT pipeline_id,id FROM jobs WHERE kind='official' AND pipeline_id IS NOT NULL ON CONFLICT DO NOTHING;
CREATE UNIQUE INDEX pipeline_successor ON jobs(pipeline_id,stage) WHERE stage IN ('analysis','quality');

INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT j.id,'','official:'||p.part,(j.params->>'end')::date,(j.params->>'end')::date
 FROM jobs j CROSS JOIN unnest(ARRAY['twse:prices','twse:institutions','tpex:prices','tpex:institutions','twse:shares','emerging:shares','emerging:prices']) p(part)
 WHERE j.kind='official' AND j.pipeline_id IS NOT NULL AND j.state NOT IN ('completed','completed_with_errors') ON CONFLICT DO NOTHING;
UPDATE jobs SET params=jsonb_set(params,'{purpose}','"daily-core"'),checkpoint='{"prepared":true}',total=7
 WHERE kind='official' AND pipeline_id IS NOT NULL AND state NOT IN ('completed','completed_with_errors');
