CREATE TABLE official_listing_runs (
 date date PRIMARY KEY, state text NOT NULL, attempts integer NOT NULL DEFAULT 0,
 next_attempt timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
 error text NOT NULL DEFAULT '', snapshot jsonb, summary jsonb
);
CREATE TABLE official_listing_state (
 symbol text PRIMARY KEY REFERENCES instruments(symbol), checked_on date NOT NULL,
 market text NOT NULL, listed_on date NOT NULL, delisted_on date, evidence jsonb NOT NULL
);
