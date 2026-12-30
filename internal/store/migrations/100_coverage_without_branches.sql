-- The days the source was asked for a stock's branch report and had none
-- (research's brokerlessDay). A backtest on 主力 or 八大行庫 asks for those of
-- every stock beforehand and of each as it loads; among two million answers it
-- took twenty seconds to find a few thousand.
CREATE INDEX coverage_without_branches ON coverage(symbol,start_date)
    WHERE dataset='TaiwanStockTradingDailyReport' AND start_date=end_date AND status IN ('source_missing','no_data');
