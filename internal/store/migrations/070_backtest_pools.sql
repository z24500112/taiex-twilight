-- A backtest whose stock pool is a 快速選股 template (research-v15): the
-- dates each stock in the template's scope was selected, and the scope of
-- each day. The screening resumes at the first stock without a row.
CREATE TABLE backtest_screen_stocks (
 run_id bigint NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
 symbol text NOT NULL,
 matched date[] NOT NULL DEFAULT '{}',
 unknown date[] NOT NULL DEFAULT '{}',
 PRIMARY KEY(run_id, symbol)
);
CREATE TABLE backtest_pools (
 run_id bigint PRIMARY KEY REFERENCES backtests(id) ON DELETE CASCADE,
 days jsonb NOT NULL DEFAULT '{}',
 completed_at timestamptz
);
