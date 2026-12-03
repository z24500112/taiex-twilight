CREATE TABLE broker_branch_days (
 symbol text NOT NULL REFERENCES instruments(symbol), date date NOT NULL,
 row_count integer NOT NULL CHECK(row_count>0), revision bigint NOT NULL,
 fetched_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(symbol,date)
);
CREATE TABLE broker_branch_daily (
 symbol text NOT NULL, date date NOT NULL, branch_id text COLLATE "C" NOT NULL,
 name text NOT NULL, buy numeric NOT NULL CHECK(buy>=0), sell numeric NOT NULL CHECK(sell>=0),
 revision bigint NOT NULL, PRIMARY KEY(symbol,date,branch_id),
 FOREIGN KEY(symbol,date) REFERENCES broker_branch_days(symbol,date) ON DELETE CASCADE
);
CREATE TABLE research_interest (
 user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 symbol text NOT NULL REFERENCES instruments(symbol), viewed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,symbol)
);
-- Completeness is established by a validated full response, never inferred from old partial rows.
