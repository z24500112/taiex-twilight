CREATE TABLE screeners (
 id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), name text NOT NULL,
 definition jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE screening_runs (
 id bigserial PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id), job_id bigint UNIQUE REFERENCES jobs(id),
 requested_date date NOT NULL, date date NOT NULL, definition jsonb NOT NULL, universe jsonb NOT NULL,
 engine_version text NOT NULL, revision bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE TABLE screening_results (
 run_id bigint NOT NULL REFERENCES screening_runs(id), symbol text NOT NULL, status text NOT NULL CHECK(status IN ('matched','unmatched','unknown')),
 sort_value double precision, payload jsonb NOT NULL, PRIMARY KEY(run_id,symbol)
);
CREATE INDEX screeners_owner ON screeners(user_id,id);
CREATE INDEX screening_runs_owner ON screening_runs(user_id,id);
CREATE INDEX screening_results_page ON screening_results(run_id,status,sort_value,symbol);
