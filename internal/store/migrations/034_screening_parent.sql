ALTER TABLE screening_runs
    ADD COLUMN parent_run_id bigint REFERENCES screening_runs(id);
