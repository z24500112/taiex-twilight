ALTER TABLE providers ADD COLUMN realtime_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE providers ADD COLUMN sponsor_verified boolean NOT NULL DEFAULT false;
ALTER TABLE providers ADD COLUMN capabilities jsonb NOT NULL DEFAULT '{}';
ALTER TABLE providers ADD COLUMN official_limit integer;
CREATE TABLE provider_budget (
 id text PRIMARY KEY, hour timestamptz NOT NULL, used integer NOT NULL DEFAULT 0,
 next_at timestamptz NOT NULL DEFAULT now(), blocked_until timestamptz
);
CREATE TABLE dataset_records (
 dataset text NOT NULL, symbol text NOT NULL, date date NOT NULL, record_key text NOT NULL,
 payload jsonb NOT NULL, revision bigint NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(dataset,symbol,date,record_key)
);
CREATE INDEX dataset_records_symbol_date ON dataset_records(symbol,dataset,date DESC);
CREATE INDEX dataset_records_components ON dataset_records((payload->>'component_stock_id'),date DESC) WHERE dataset='TaiwanStockActiveETFHolding';
CREATE TABLE realtime_quotes (
 symbol text PRIMARY KEY, trading_date date NOT NULL, source_time timestamptz NOT NULL,
 fetched_at timestamptz NOT NULL, payload jsonb NOT NULL
);
CREATE TABLE realtime_state (id text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE intraday_interest (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 PRIMARY KEY(symbol,date)
);
CREATE TABLE sampled_minutes (
 date date NOT NULL, symbol text NOT NULL, minute timestamptz NOT NULL, session text NOT NULL,
 open numeric NOT NULL, high numeric NOT NULL, low numeric NOT NULL, close numeric NOT NULL,
 volume bigint, amount numeric, average numeric, last_total bigint,
 first_at timestamptz NOT NULL, last_at timestamptz NOT NULL, observations integer NOT NULL DEFAULT 1,
 missing boolean NOT NULL DEFAULT false, revision bigint NOT NULL DEFAULT 1,
 PRIMARY KEY(date,symbol,minute)
) PARTITION BY RANGE(date);
CREATE TABLE official_minutes (
 symbol text NOT NULL, date date NOT NULL, minute timestamptz NOT NULL, session text NOT NULL,
 open numeric NOT NULL, high numeric NOT NULL, low numeric NOT NULL, close numeric NOT NULL,
 volume bigint, revision bigint NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(symbol,date,minute)
);
CREATE TABLE official_minute_days (
 symbol text NOT NULL, date date NOT NULL, row_count integer NOT NULL, revision bigint NOT NULL,
 fetched_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(symbol,date)
);
CREATE TABLE market_holidays (date date PRIMARY KEY, description text NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX job_items_recent_pending ON job_items(job_id,end_date DESC,id) WHERE state='pending';
