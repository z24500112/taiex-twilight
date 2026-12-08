-- R4 崩盤破底反轉判讀 (internal/r4): the model's daily inputs, the listed
-- market cap archive, the workbook's C/F wording and each day's reading.

-- One row of model inputs per trading day (r4.Row as JSON). The accepted
-- history through 2026-12-04 comes from the user's handoff package; later
-- days are assembled from the site's data. A stored day is not rewritten.
CREATE TABLE r4_inputs (
    date date PRIMARY KEY,
    row jsonb NOT NULL,
    origin text NOT NULL CHECK (origin IN ('handoff', 'site')),
    -- Where each value came from.
    sources jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
);

-- TWSE's homepage keeps only the last five trading days of the listed market
-- cap (NTD 100 million), so every value seen is kept here.
CREATE TABLE r4_market_caps (
    date date PRIMARY KEY,
    value_yi double precision NOT NULL CHECK (value_yi > 0),
    origin text NOT NULL CHECK (origin IN ('twse_home', 'manual')),
    anchor_date date,
    raw_sha256 text,
    fetched_at timestamptz NOT NULL DEFAULT now()
);

-- The accepted workbook's C (主狀態) and F (大回檔警報存續) wording.
CREATE TABLE r4_labels (
    date date PRIMARY KEY,
    c text NOT NULL,
    f text NOT NULL
);

-- Each evaluated day's reading (r4.Payload) and the engine that produced it.
CREATE TABLE r4_daily (
    date date PRIMARY KEY,
    payload jsonb NOT NULL,
    engine text NOT NULL,
    computed_at timestamptz NOT NULL DEFAULT now()
);

-- The next trading day still waiting for its inputs, and what it lacks.
CREATE TABLE r4_runs (
    date date PRIMARY KEY,
    missing text[] NOT NULL DEFAULT '{}',
    reason text NOT NULL DEFAULT '',
    attempts integer NOT NULL DEFAULT 0,
    next_attempt timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
