-- The next-day odds are graded by versioned rule sets (Algorithms in
-- internal/disposition): every version grades every day, so the page can
-- switch between them and compare their records. The rows are computed
-- again from the stored lists.
DROP TABLE disposition_watch;
DROP TABLE disposition_watch_days;

CREATE TABLE disposition_watch (
 date date NOT NULL,
 version text NOT NULL,
 symbol text NOT NULL,
 market text NOT NULL,
 name text NOT NULL,
 routes text[] NOT NULL,
 needs_first boolean NOT NULL,
 official boolean NOT NULL,
 situation text NOT NULL,
 level text NOT NULL,
 distance double precision,
 thresholds jsonb NOT NULL,
 evidence jsonb NOT NULL,
 PRIMARY KEY (date, version, symbol)
);

CREATE TABLE disposition_watch_days (
 date date NOT NULL,
 version text NOT NULL,
 signature text NOT NULL,
 row_count integer NOT NULL,
 computed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (date, version)
);
