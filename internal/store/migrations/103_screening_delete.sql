-- 刪除選股紀錄 (user, 2026-12-31): a refinement keeps its own stocks and its
-- whole conditions, so it stays when the screening it refined is deleted, and
-- goes on naming it by its number.
ALTER TABLE screening_runs DROP CONSTRAINT screening_runs_parent_run_id_fkey;
