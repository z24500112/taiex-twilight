CREATE TABLE intraday_feed_state (
 feed text PRIMARY KEY, last_success_at timestamptz, outage_start timestamptz,
 reason text NOT NULL DEFAULT '', next_retry timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE intraday_outages (
 id bigserial PRIMARY KEY, feed text NOT NULL, started_at timestamptz NOT NULL,
 recovered_at timestamptz NOT NULL, reason text NOT NULL,
 UNIQUE(feed,started_at)
);
CREATE TABLE intraday_recovery (
 id bigserial PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('stock','market')),
 symbol text NOT NULL, contract text NOT NULL DEFAULT '', session text NOT NULL,
 trading_date date NOT NULL, query_date date NOT NULL, dataset text NOT NULL,
 gap_start timestamptz NOT NULL, gap_end timestamptz NOT NULL CHECK(gap_end>gap_start),
 due_at timestamptz NOT NULL, state text NOT NULL DEFAULT 'waiting_publication',
 reason text NOT NULL DEFAULT '採樣中斷，等待正式分鐘資料核對',
 job_id bigint REFERENCES jobs(id), recovered_at timestamptz,
 checked_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(kind,symbol,contract,session,trading_date,gap_start)
);
CREATE INDEX intraday_recovery_pending ON intraday_recovery(kind,state,due_at);
CREATE INDEX intraday_recovery_read ON intraday_recovery(kind,symbol,trading_date);
