CREATE TABLE company_capital (
    symbol text NOT NULL,
    data_date date NOT NULL,
    market text NOT NULL,
    amount bigint NOT NULL CHECK (amount > 0),
    PRIMARY KEY (symbol, data_date, market)
);
CREATE FUNCTION capital_at(stock_symbol text, stock_kind text, cutoff date)
RETURNS TABLE (paid_capital bigint, capital_date date, capital_tier text)
LANGUAGE sql STABLE AS $$
    SELECT amount, data_date, CASE
        WHEN amount <= 1000000000 THEN 'small'
        WHEN amount <= 2000000000 THEN 'mid_small'
        WHEN amount < 5000000000 THEN 'medium'
        ELSE 'large' END
    FROM company_capital WHERE stock_kind = 'stock'
      AND symbol = stock_symbol AND data_date <= cutoff
    ORDER BY data_date DESC, CASE market WHEN 'twse' THEN 1 WHEN 'tpex' THEN 2 ELSE 3 END
    LIMIT 1
$$;
CREATE TABLE capital_imports (
    market text PRIMARY KEY, next_attempt timestamptz NOT NULL,
    data_date date, row_count integer, error text
);
