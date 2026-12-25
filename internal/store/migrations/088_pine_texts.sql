-- 快速選股 with a Pine script (user, 2026-12-26): a condition on the texts a
-- script writes on the day's candle.

-- The scripts such conditions read, each kept once by its hash: a condition
-- names the hash, so a template, a run and a shared copy stay small and say
-- exactly which script they mean.
CREATE TABLE pine_text_scripts (
    script text PRIMARY KEY CHECK (script ~ '^[0-9a-f]{64}$'),
    source text NOT NULL CHECK (length(source) BETWEEN 1 AND 1048576),
    -- The texts the script can draw (pinescreen.Analysis), read by the worker.
    analysis jsonb,
    analysis_state text NOT NULL DEFAULT 'pending' CHECK (analysis_state IN ('pending','done','failed')),
    -- Whoever brought it first: the libraries it imports are read as theirs.
    created_by bigint REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pine_text_scripts_to_analyze ON pine_text_scripts(created_at) WHERE analysis_state = 'pending';

-- What a script wrote on a stock's candle of a day, for whoever asks next:
-- a notification or a screening with the same script and day takes it from
-- here instead of calculating again. It counts while the engine is the same
-- and every data read it was calculated from still gives the same answer.
CREATE TABLE pine_text_results (
    script text NOT NULL,
    -- 0, or the member whose own libraries the script imports.
    owner bigint NOT NULL,
    bars integer NOT NULL,
    date date NOT NULL,
    symbol text NOT NULL,
    engine text NOT NULL,
    status text NOT NULL CHECK (status IN ('ok','stale')),
    texts jsonb NOT NULL,
    notes jsonb NOT NULL,
    -- [{"path":…,"sum":…}]: the reads and the sha256 of each answer.
    reads jsonb NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (script, date, symbol, bars, owner)
);
CREATE INDEX pine_text_results_by_age ON pine_text_results(at);

-- The stocks of a screening that its scripts decide, waiting for the script
-- worker. The screening keeps wanted_at fresh while it runs: what a stopped
-- one asked for is not calculated.
CREATE TABLE screening_texts (
    run_id bigint NOT NULL REFERENCES screening_runs(id) ON DELETE CASCADE,
    date date NOT NULL,
    symbol text NOT NULL,
    script text NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','done')),
    wanted_at timestamptz NOT NULL DEFAULT now(),
    -- research.ScriptText, once done.
    result jsonb,
    PRIMARY KEY (run_id, date, symbol, script)
);
CREATE INDEX screening_texts_open ON screening_texts(run_id) WHERE state <> 'done';
