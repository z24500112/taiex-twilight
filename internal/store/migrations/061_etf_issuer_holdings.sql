-- The ETF issuers' daily portfolios: each stock's share count in an ETF at a
-- trading day's close, read for every quarter's end so that the trust
-- estimate's quarterly base can count the ETFs exactly (compare with the
-- MOPS percentages of etf_quarter_holdings).
CREATE TABLE etf_issuer_holdings (
 trade_date date NOT NULL,
 issuer text NOT NULL,
 ticker text NOT NULL,
 fund text NOT NULL,
 symbol text NOT NULL,
 shares numeric NOT NULL CHECK (shares >= 0),
 nav numeric,
 revision bigint NOT NULL,
 PRIMARY KEY (trade_date, issuer, ticker, symbol)
);
CREATE INDEX etf_issuer_holdings_symbol ON etf_issuer_holdings(symbol, trade_date);

-- One row per ETF and quarter end: the portfolio announced on the next
-- trading day holds the quarter end's close. domestic is false for an ETF
-- that holds no domestic stocks (its other quarters are skipped).
CREATE TABLE etf_issuer_imports (
 issuer text NOT NULL,
 ticker text NOT NULL,
 quarter_end date NOT NULL,
 next_attempt timestamptz NOT NULL DEFAULT now(),
 imported_at timestamptz,
 row_count integer,
 error text,
 PRIMARY KEY (issuer, ticker, quarter_end)
);
