-- The investment trust funds' quarterly holdings of domestic listed and OTC
-- stocks, from the Securities Investment Trust & Consulting Association's
-- report of each fund company (IN2630): the market value each fund held at the
-- quarter's end. The ownership API turns a quarter's sum into the trust
-- holding estimate's starting point.
CREATE TABLE sitca_fund_holdings (
 quarter_end date NOT NULL,
 company text NOT NULL,
 fund text NOT NULL,
 symbol text NOT NULL,
 kind text NOT NULL,
 amount numeric NOT NULL CHECK (amount >= 0),
 nav_percent numeric,
 revision bigint NOT NULL,
 PRIMARY KEY (quarter_end, company, fund, symbol, kind)
);
CREATE INDEX sitca_fund_holdings_symbol ON sitca_fund_holdings(symbol, quarter_end);

-- One row per quarter and fund company: a quarter is used only when every
-- company listed for it has been imported.
CREATE TABLE sitca_imports (
 quarter_end date NOT NULL,
 company text NOT NULL,
 next_attempt timestamptz NOT NULL DEFAULT now(),
 imported_at timestamptz,
 row_count integer,
 error text,
 PRIMARY KEY (quarter_end, company)
);
