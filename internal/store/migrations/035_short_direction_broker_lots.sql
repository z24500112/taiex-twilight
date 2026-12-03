-- Preserve saved percentage rules and their signals. The market pages select the newest rule.
WITH new_rule AS (
 INSERT INTO rules(name,params)
 SELECT '短線方向 · 主力區間淨張數', params || '{"direction_basis":"broker-interval-daily-lots-v1"}'::jsonb
 FROM rules ORDER BY id DESC LIMIT 1
 RETURNING id
)
INSERT INTO jobs(kind,params,message)
SELECT 'recalculate',jsonb_build_object('rule_id',id),'主力區間淨張數規則歷史重算'
FROM new_rule WHERE EXISTS (SELECT 1 FROM prices) OR EXISTS (SELECT 1 FROM imported_metrics);

-- Branch ingests publish a new revision of the complete day in the same transaction.
CREATE TRIGGER branch_days_direction_refresh AFTER INSERT OR DELETE ON broker_branch_days
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER branch_days_direction_revision AFTER UPDATE ON broker_branch_days
 FOR EACH ROW WHEN (OLD.revision IS DISTINCT FROM NEW.revision) EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER branch_supplements_direction_refresh AFTER INSERT OR DELETE ON broker_branch_supplements
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER branch_supplements_direction_revision AFTER UPDATE ON broker_branch_supplements
 FOR EACH ROW WHEN (OLD.revision IS DISTINCT FROM NEW.revision) EXECUTE FUNCTION request_finmind_analysis();
