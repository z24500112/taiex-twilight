-- What a screening and the market list need of each stock's 估值 on each
-- trading day (user, 2026-12-23), derived by internal/valuation from what was
-- public that day. discount is how far the close is below the middle of the
-- range (negative above it), river the place of the price/earnings ratio in
-- the stock's last five years (0 = the lowest), growth the coming four
-- quarters' estimated earnings over the last four's, target_change the
-- analysts' target price against 90 days before, roe the last four quarters'
-- profit over the average equity. A figure that cannot be derived is NULL.
CREATE TABLE valuation_days (
 symbol text NOT NULL,
 date date NOT NULL,
 version text NOT NULL,
 close double precision NOT NULL,
 low double precision, mid double precision, high double precision,
 discount double precision, river double precision, growth double precision,
 target_change double precision, roe double precision,
 character text NOT NULL DEFAULT '',
 source text NOT NULL DEFAULT '',
 PRIMARY KEY (symbol, date)
);
CREATE INDEX valuation_days_date ON valuation_days (date);

-- How far each stock is computed: every trading day from first to through,
-- the last ones from figures of which signature stands.
CREATE TABLE valuation_day_stocks (
 symbol text PRIMARY KEY,
 version text NOT NULL,
 first date NOT NULL,
 through date NOT NULL,
 signature text NOT NULL,
 computed_at timestamptz NOT NULL DEFAULT now()
);
