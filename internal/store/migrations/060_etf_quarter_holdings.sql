-- The listed ETFs' holdings at each quarter's end from MOPS (基金每季持股明細,
-- t78sb04_q2): every stock a fund holds, as a percentage of its net assets
-- (two decimals). SITCA's IN2630 keeps only positions of 1% and more; these
-- fill in the rest, priced with the fund's net assets that the IN2630
-- positions of the same fund give.
CREATE TABLE etf_quarter_holdings (
 quarter_end date NOT NULL,
 company text NOT NULL,
 fund text NOT NULL,
 symbol text NOT NULL,
 ratio numeric NOT NULL CHECK (ratio >= 0 AND ratio <= 100),
 revision bigint NOT NULL,
 PRIMARY KEY (quarter_end, company, fund, symbol)
);
CREATE INDEX etf_quarter_holdings_symbol ON etf_quarter_holdings(symbol, quarter_end);

CREATE TABLE etf_quarter_imports (
 quarter_end date PRIMARY KEY,
 next_attempt timestamptz NOT NULL DEFAULT now(),
 imported_at timestamptz,
 row_count integer,
 error text
);
