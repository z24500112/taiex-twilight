-- 回測結果's columns a member turns on (user, 2026-12-31: 「回測結果 顯示進場
-- 出場的列表 可以做想市場篩選欄位設定那樣」): the values of a stock on the days
-- a backtest decided to buy and to sell it, worked out when somebody first
-- asks for them.
CREATE TABLE backtest_trade_values (
    run_id bigint PRIMARY KEY REFERENCES backtests(id) ON DELETE CASCADE,
    -- What they were worked out by, and the backtest as it was then: one
    -- continued since has other trades.
    version text NOT NULL,
    run_mark text NOT NULL,
    -- Some value was not there: a later look may find it.
    blank boolean NOT NULL,
    result jsonb NOT NULL,
    computed_at timestamptz NOT NULL DEFAULT now()
);
