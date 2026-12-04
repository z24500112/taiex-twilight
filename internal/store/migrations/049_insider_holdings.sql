-- The exchanges' monthly open data of insider holdings (directors, managers,
-- major shareholders and their related parties) is imported once a day per
-- market; the holdings themselves are stored as MOPSInsiderHoldings records.
CREATE TABLE insider_imports (
    market text PRIMARY KEY, next_attempt timestamptz NOT NULL,
    data_month date, row_count integer, error text
);
