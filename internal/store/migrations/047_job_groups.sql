-- One durable job for each automatic purpose, processing date and rule.
CREATE UNIQUE INDEX jobs_group_key ON jobs ((params->>'purpose'),(params->>'end'),(coalesce(params->>'rule_id','')))
 WHERE checkpoint @> '{"grouped":true}';
CREATE TABLE release_repair_links (
 source_item_id bigint PRIMARY KEY REFERENCES job_items(id) ON DELETE CASCADE,
 repair_item_id bigint NOT NULL REFERENCES job_items(id) ON DELETE RESTRICT
);
CREATE INDEX release_repair_target ON release_repair_links(repair_item_id);
CREATE INDEX jobs_automatic_backlog ON jobs((params->>'purpose'),id) WHERE state IN ('queued','running','waiting','paused','needs_input');

CREATE INDEX job_items_first_pass ON job_items(job_id) WHERE state IN ('pending','running')
 AND retry_kind NOT IN ('source_missing','publication','calculation');

-- Broker branch revisions affect the 1/5/10/20-session direction windows only.
-- Price, institutional, share and broker-total changes still propagate to the latest day.
ALTER TABLE analysis_refresh ADD COLUMN through_date date;
CREATE INDEX calendar_open_date_lookup ON calendar(date) WHERE is_open;
CREATE OR REPLACE FUNCTION request_finmind_analysis() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_symbol text; target_date date; through_day date;
BEGIN
 IF TG_OP='DELETE' THEN target_symbol:=OLD.symbol; target_date:=OLD.date;
 ELSE
  target_symbol:=NEW.symbol; target_date:=NEW.date;
  IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM instruments WHERE symbol=target_symbol AND kind='stock') THEN
  IF TG_TABLE_NAME IN ('broker_branch_days','broker_branch_supplements') THEN
   SELECT date INTO through_day FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date>=target_date ORDER BY date OFFSET 19 LIMIT 1) boundary;
  END IF;
  INSERT INTO analysis_refresh(symbol,from_date,through_date) VALUES(target_symbol,target_date,through_day)
  ON CONFLICT(symbol) DO UPDATE SET from_date=least(analysis_refresh.from_date,excluded.from_date),
  through_date=CASE WHEN analysis_refresh.through_date IS NOT NULL AND excluded.through_date IS NOT NULL
   THEN greatest(analysis_refresh.through_date,excluded.through_date) END;
 END IF;
 RETURN NULL;
END;
$$;
