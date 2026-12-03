CREATE TABLE instrument_events (
 id bigserial PRIMARY KEY, symbol text NOT NULL REFERENCES instruments(symbol),
 kind text NOT NULL CHECK(kind IN ('listing','suspension','delisting')),
 start_date date, resume_date date, observed_on date NOT NULL,
 source text NOT NULL, source_key text NOT NULL, url text NOT NULL DEFAULT '',
 reason text NOT NULL, evidence jsonb NOT NULL DEFAULT '{}',
 revision bigint NOT NULL DEFAULT nextval('data_revision_seq'), fetched_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(source,source_key)
);
CREATE INDEX instrument_events_lookup ON instrument_events(symbol,kind,start_date);
CREATE TABLE quality_cases (
 symbol text PRIMARY KEY REFERENCES instruments(symbol), first_date date NOT NULL,
 origin text NOT NULL DEFAULT 'automatic', seed_evidence jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE quality_checks (
 id bigserial PRIMARY KEY, symbol text NOT NULL REFERENCES quality_cases(symbol), date date NOT NULL,
 category text NOT NULL CHECK(category IN ('resolved','new_listing','suspended','terminated','unresolved','pending_recalculation')),
 result jsonb NOT NULL, checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quality_checks_latest ON quality_checks(date,symbol,id DESC);
CREATE INDEX quality_checks_history ON quality_checks(symbol,date DESC,id DESC);
CREATE TABLE quality_refresh (
 symbol text PRIMARY KEY, from_date date NOT NULL, queued_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE quality_sources (
 id text PRIMARY KEY, last_attempt timestamptz, last_success timestamptz, error text NOT NULL DEFAULT ''
);
CREATE TABLE user_chart_preferences (
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 timeframe text NOT NULL CHECK(timeframe IN ('day','1','5','10','15','30','60')),
 value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,timeframe)
);
CREATE FUNCTION request_quality_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r jsonb; d date;
BEGIN
 r := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 IF TG_TABLE_NAME='signals' AND r->>'profile'<>'finmind' THEN RETURN NULL; END IF;
 d := COALESCE((r->>'date')::date,(r->>'start_date')::date,(r->>'observed_on')::date,'1900-01-01'::date);
 INSERT INTO quality_refresh(symbol,from_date) VALUES(r->>'symbol',d)
 ON CONFLICT(symbol) DO UPDATE SET from_date=LEAST(quality_refresh.from_date,excluded.from_date),queued_at=now();
 RETURN NULL;
END $$;
CREATE TRIGGER prices_quality AFTER INSERT OR UPDATE OR DELETE ON prices FOR EACH ROW EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER brokers_quality AFTER INSERT OR UPDATE OR DELETE ON broker_daily FOR EACH ROW EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER signals_quality AFTER INSERT OR UPDATE OR DELETE ON signals FOR EACH ROW EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER events_quality AFTER INSERT OR UPDATE OR DELETE ON instrument_events FOR EACH ROW EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER instruments_quality AFTER INSERT OR UPDATE OF listed_on,delisted_on,market ON instruments FOR EACH ROW EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER evidence_quality AFTER INSERT OR UPDATE OF payload ON raw_data FOR EACH ROW WHEN(NEW.source='finmind' AND NEW.dataset='prices') EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER evidence_removed_quality AFTER DELETE ON raw_data FOR EACH ROW WHEN(OLD.source='finmind' AND OLD.dataset='prices') EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER recalculated_quality AFTER UPDATE OF state ON job_items FOR EACH ROW WHEN(NEW.dataset='analysis' AND NEW.state='fetched' AND OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION request_quality_check();
