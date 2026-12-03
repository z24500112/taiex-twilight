ALTER TABLE screening_runs ADD COLUMN range_start date, ADD COLUMN range_end date;

CREATE TABLE screening_run_days (
    run_id bigint NOT NULL REFERENCES screening_runs(id),
    date date NOT NULL,
    universe jsonb NOT NULL,
    total integer GENERATED ALWAYS AS (jsonb_array_length(universe)) STORED,
    completed_at timestamptz,
    PRIMARY KEY (run_id, date)
);
INSERT INTO screening_run_days (run_id, date, universe, completed_at)
SELECT id, date, CASE WHEN jsonb_typeof(universe) = 'array' THEN universe ELSE '[]'::jsonb END, completed_at
FROM screening_runs;
ALTER TABLE screening_runs DROP COLUMN universe;

ALTER TABLE screening_results ADD COLUMN date date;
UPDATE screening_results r SET date = s.date FROM screening_runs s WHERE s.id = r.run_id;
ALTER TABLE screening_results ALTER COLUMN date SET NOT NULL,
    DROP CONSTRAINT screening_results_pkey,
    ADD PRIMARY KEY (run_id, date, symbol),
    ADD FOREIGN KEY (run_id, date) REFERENCES screening_run_days(run_id, date);
DROP INDEX screening_results_page;
CREATE INDEX screening_results_page ON screening_results(run_id, date, status, sort_value, symbol);
