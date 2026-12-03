
CREATE TABLE IF NOT EXISTS users (
 id bigserial PRIMARY KEY, username text NOT NULL UNIQUE, password_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
 token_hash text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 csrf text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE SEQUENCE data_revision_seq;
CREATE TABLE providers (
 id text PRIMARY KEY, encrypted_token text NOT NULL DEFAULT '', enabled boolean NOT NULL DEFAULT true,
 paid_enabled boolean NOT NULL DEFAULT false, requests_per_hour integer NOT NULL DEFAULT 250 CHECK(requests_per_hour BETWEEN 10 AND 10000),
 last_test jsonb, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO providers(id) VALUES ('finmind');
CREATE TABLE instruments (
 symbol text PRIMARY KEY, name text NOT NULL, market text NOT NULL DEFAULT 'unknown',
 kind text NOT NULL DEFAULT 'stock', industry text NOT NULL DEFAULT '',
 listed_on date, delisted_on date, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE market_periods (
 symbol text NOT NULL REFERENCES instruments(symbol), market text NOT NULL, from_date date NOT NULL,
 to_date date, source text NOT NULL, PRIMARY KEY(symbol,market,from_date)
);
CREATE TABLE calendar (
 market text NOT NULL, date date NOT NULL, is_open boolean NOT NULL,
 source text NOT NULL, PRIMARY KEY(market,date)
);
CREATE TABLE raw_data (
 source text NOT NULL, dataset text NOT NULL, symbol text NOT NULL, date date NOT NULL,
 payload jsonb NOT NULL, revision bigint NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(source,dataset,symbol,date)
);
CREATE TABLE raw_revisions (
 id bigserial PRIMARY KEY, source text NOT NULL, dataset text NOT NULL, symbol text NOT NULL,
 date date NOT NULL, payload jsonb NOT NULL, revision bigint NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE prices (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 open numeric, high numeric, low numeric, close numeric, previous_average numeric,
 volume bigint NOT NULL DEFAULT 0, amount numeric, change numeric, market text NOT NULL,
 source text NOT NULL, revision bigint NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(symbol,date)
);
CREATE INDEX prices_date_idx ON prices(date,symbol);
CREATE TABLE institutional (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 trust_buy bigint, trust_sell bigint, foreign_buy bigint, foreign_sell bigint,
 dealer_buy bigint, dealer_sell bigint, source text NOT NULL, revision bigint NOT NULL,
 PRIMARY KEY(symbol,date)
);
CREATE TABLE shares (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 issued bigint CHECK(issued>0), source text NOT NULL, revision bigint NOT NULL, PRIMARY KEY(symbol,date)
);
CREATE TABLE broker_daily (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 top_buy bigint NOT NULL, top_sell bigint NOT NULL, top_k integer NOT NULL,
 source text NOT NULL, revision bigint NOT NULL, PRIMARY KEY(symbol,date)
);
CREATE TABLE imported_metrics (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 profile text NOT NULL DEFAULT 'excel', values jsonb NOT NULL, source text NOT NULL,
 revision bigint NOT NULL, PRIMARY KEY(symbol,date,profile)
);
CREATE TABLE rules (
 id bigserial PRIMARY KEY, name text NOT NULL, params jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), created_by bigint REFERENCES users(id)
);
INSERT INTO rules(name,params) VALUES ('Excel 公式 v1', '{"hold_volume_min":0.10,"launch_volume_min":0.10,"launch_trust_min":0.01,"launch_broker_min":0.01,"improve_broker_min":0.01,"direction_trust_min":0.02}');
CREATE TABLE signals (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL, profile text NOT NULL,
 rule_id bigint NOT NULL REFERENCES rules(id), revision bigint NOT NULL,
 list_signal text NOT NULL, direction text NOT NULL, status text NOT NULL,
 missing jsonb NOT NULL, metrics jsonb NOT NULL, evidence jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(symbol,date,profile,rule_id,revision)
);
CREATE INDEX signals_lookup_idx ON signals(date,profile,rule_id,symbol,revision DESC);
CREATE TABLE watchlists (
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE, symbol text NOT NULL REFERENCES instruments(symbol),
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,symbol)
);
CREATE TABLE jobs (
 id bigserial PRIMARY KEY, kind text NOT NULL, state text NOT NULL DEFAULT 'queued',
 params jsonb NOT NULL DEFAULT '{}', checkpoint jsonb NOT NULL DEFAULT '{}',
 total integer NOT NULL DEFAULT 0, done integer NOT NULL DEFAULT 0, failed integer NOT NULL DEFAULT 0,
 message text NOT NULL DEFAULT '', report jsonb NOT NULL DEFAULT '{}',
 lease_until timestamptz, next_run timestamptz NOT NULL DEFAULT now(),
 created_by bigint REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_state_idx ON jobs(state,next_run);
CREATE TABLE job_items (
 id bigserial PRIMARY KEY, job_id bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 symbol text NOT NULL DEFAULT '', dataset text NOT NULL, start_date date NOT NULL, end_date date NOT NULL,
 state text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
 row_count integer NOT NULL DEFAULT 0, message text NOT NULL DEFAULT '',
 UNIQUE(job_id,symbol,dataset,start_date,end_date)
);
CREATE INDEX job_items_pending_idx ON job_items(job_id,state,id);
CREATE TABLE coverage (
 symbol text NOT NULL, dataset text NOT NULL, start_date date NOT NULL, end_date date NOT NULL,
 source text NOT NULL, status text NOT NULL, rows integer NOT NULL DEFAULT 0,
 message text NOT NULL DEFAULT '', checked_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(symbol,dataset,start_date,end_date,source)
);
CREATE TABLE import_batches (
 id bigserial PRIMARY KEY, filename text NOT NULL, file_hash text NOT NULL,
 state text NOT NULL DEFAULT 'preview', payload jsonb NOT NULL, summary jsonb NOT NULL,
 created_by bigint NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), committed_at timestamptz
);

