-- The dealers' daily buying and selling of listed stocks before the
-- institutional history (FinMind and the exchange's T86 start on
-- 2012-05-02), from the exchange's 自營商買賣超彙總表 (TWT43U, from
-- 2004-12-17; its 2012-05-02 figures equal the institutional table's dealer
-- totals). Only the dealer holding estimate's running sum reads it.
CREATE TABLE dealer_history (
 symbol text NOT NULL,
 date date NOT NULL,
 dealer_buy bigint NOT NULL,
 dealer_sell bigint NOT NULL,
 PRIMARY KEY (symbol, date)
);

CREATE TABLE dealer_history_imports (
 date date PRIMARY KEY,
 next_attempt timestamptz NOT NULL DEFAULT now(),
 imported_at timestamptz,
 row_count integer,
 error text
);
