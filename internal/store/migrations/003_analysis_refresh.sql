-- Canonical daily data and its invalidation commit together. Raw snapshots and
-- Excel metrics intentionally do not enter the FinMind recalculation queue.
CREATE TABLE analysis_refresh (
 symbol text PRIMARY KEY REFERENCES instruments(symbol) ON DELETE CASCADE,
 from_date date NOT NULL,
 queued_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION request_finmind_analysis() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_symbol text; target_date date;
BEGIN
 IF TG_OP='DELETE' THEN
  target_symbol:=OLD.symbol; target_date:=OLD.date;
 ELSE
  target_symbol:=NEW.symbol; target_date:=NEW.date;
  IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM instruments WHERE symbol=target_symbol AND kind='stock') THEN
  INSERT INTO analysis_refresh(symbol,from_date) VALUES(target_symbol,target_date)
  ON CONFLICT(symbol) DO UPDATE SET from_date=LEAST(analysis_refresh.from_date,excluded.from_date);
 END IF;
 RETURN NULL;
END;
$$;

CREATE TRIGGER prices_analysis_refresh AFTER INSERT OR UPDATE OR DELETE ON prices
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER institutions_analysis_refresh AFTER INSERT OR UPDATE OR DELETE ON institutional
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER shares_analysis_refresh AFTER INSERT OR UPDATE OR DELETE ON shares
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER broker_analysis_refresh AFTER INSERT OR UPDATE OR DELETE ON broker_daily
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
