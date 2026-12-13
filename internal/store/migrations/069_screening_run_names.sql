-- The name of the 選股範本 a screening ran from, as the editor showed it when
-- the member pressed 開始選股; a refinement keeps its parent's. Runs from
-- before it have none.
ALTER TABLE screening_runs ADD COLUMN name text NOT NULL DEFAULT '';
