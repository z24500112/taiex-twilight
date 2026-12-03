-- Evidence revisions still fence out stale writers, but an unchanged issuance
-- count must not create another SOP calculation on every daily recheck.
DROP TRIGGER shares_analysis_refresh ON shares;
CREATE TRIGGER shares_analysis_refresh AFTER INSERT OR DELETE ON shares
 FOR EACH ROW EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER shares_value_analysis_refresh AFTER UPDATE ON shares
 FOR EACH ROW WHEN ((OLD.issued,OLD.source) IS DISTINCT FROM (NEW.issued,NEW.source))
 EXECUTE FUNCTION request_finmind_analysis();
