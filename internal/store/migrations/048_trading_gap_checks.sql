CREATE TABLE trading_gap_checks (
 symbol text NOT NULL, market text NOT NULL, month date NOT NULL,
 checked_at timestamptz NOT NULL DEFAULT now(), next_check timestamptz NOT NULL,
 error text NOT NULL DEFAULT '', PRIMARY KEY(symbol,market,month)
);

CREATE OR REPLACE FUNCTION broker_day_absence(sym text, target date)
RETURNS TABLE(state text,message text) LANGUAGE sql STABLE AS $$
 SELECT proof.state,proof.message FROM (VALUES
  ('no_trades','no_trades','正式行情確認當日無成交'),
  ('suspended','skipped','官方紀錄確認當日停止交易'),
  ('unlisted','skipped','目標日期尚未掛牌'),
  ('delisted','skipped','目標日期已終止掛牌'),
  ('closed','skipped','交易日曆確認當日休市')
 ) AS proof(reason,state,message)
 WHERE proof.reason=CASE
 WHEN sym='' OR EXISTS(SELECT 1 FROM prices WHERE symbol=sym AND date=target AND (volume>0 OR amount>0))
 OR EXISTS(SELECT 1 FROM broker_daily WHERE symbol=sym AND date=target AND (top_buy>0 OR top_sell>0))
 OR EXISTS(SELECT 1 FROM broker_branch_days WHERE symbol=sym AND date=target AND row_count>0)
 THEN ''
 WHEN EXISTS(SELECT 1 FROM instruments WHERE symbol=sym AND listed_on>target) THEN 'unlisted'
 WHEN EXISTS(SELECT 1 FROM instruments WHERE symbol=sym AND delisted_on<=target) THEN 'delisted'
 WHEN EXISTS(SELECT 1 FROM instrument_events ev WHERE ev.symbol=sym AND ev.kind='suspension'
 AND (ev.source<>'exchange-trading-notice' OR target<=coalesce((ev.evidence->>'stop_through')::date,target))
 AND ((ev.start_date IS NULL AND ev.observed_on=target AND (ev.resume_date IS NULL OR target<ev.resume_date))
 OR (ev.start_date<=target AND (target<ev.resume_date OR (ev.resume_date IS NULL AND target<=greatest(ev.start_date,ev.observed_on)))))
 ) THEN 'suspended'
 WHEN EXISTS(SELECT 1 FROM market_holidays WHERE date=target)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=target AND market='all' AND NOT is_open) THEN 'closed'
 WHEN EXISTS(SELECT 1 FROM effective_broker_daily WHERE symbol=sym AND date=target AND confirmed_no_trades) THEN 'no_trades'
 ELSE '' END
$$;

-- Only trading-dependent, symbol-specific gaps can be closed by a trading halt.
-- Outstanding filings, shareholder balances and other non-trading data remain independent.
CREATE FUNCTION trading_gap_absence(ds text,sym text,day date) RETURNS TABLE(state text,message text)
LANGUAGE sql STABLE AS $$
 SELECT b.state,coalesce((SELECT concat(ev.reason,'（',ev.start_date,' 起，',ev.resume_date,' 恢復買賣）')
 FROM instrument_events ev WHERE ev.source='exchange-trading-notice' AND ev.kind='suspension'
 AND ev.symbol=sym AND ev.start_date<=day AND day<ev.resume_date AND b.state='skipped'
 AND day<=coalesce((ev.evidence->>'stop_through')::date,day)
 ORDER BY ev.observed_on DESC,ev.id DESC LIMIT 1),(SELECT ev.reason FROM instrument_events ev WHERE ev.symbol=sym AND ev.kind='suspension'
 AND ev.observed_on=day AND ev.source IN ('tpex-dated-status','twse-delisting-halt') AND b.state='skipped'
 ORDER BY ev.id DESC LIMIT 1),b.message)
 FROM broker_day_absence(sym,day) b
 WHERE ds IN ('TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport')
 AND (b.state<>'no_trades' OR ds IN ('TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport'))
 AND NOT (ds='TaiwanStockBrokerDailyConcentration' AND b.state='skipped' AND EXISTS(SELECT 1 FROM broker_daily WHERE symbol=sym AND date=day))
 AND NOT (ds='TaiwanStockTradingDailyReport' AND EXISTS(SELECT 1 FROM broker_branch_days WHERE symbol=sym AND date=day))
 AND NOT (ds='TaiwanStockPrice' AND EXISTS(SELECT 1 FROM prices WHERE symbol=sym AND date=day))
 AND NOT (ds='TaiwanStockInstitutionalInvestorsBuySell' AND EXISTS(SELECT 1 FROM institutional WHERE symbol=sym AND date=day))
$$;

-- The recovery scanner and the download path must agree about a closed gap.
CREATE OR REPLACE FUNCTION postclose_gap_evidence(ds text,sym text,day date) RETURNS text LANGUAGE sql STABLE AS $$
 SELECT CASE
 WHEN ds NOT IN ('TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport') OR sym='' THEN postclose_dataset_evidence(ds,sym,day)
 WHEN ds='TaiwanStockBrokerDailyConcentration' AND EXISTS(SELECT 1 FROM broker_daily WHERE symbol=sym AND date=day) THEN 'fetched'
 WHEN ds='TaiwanStockPrice' AND EXISTS(SELECT 1 FROM prices WHERE symbol=sym AND date=day AND volume IS NOT NULL) THEN 'fetched'
 WHEN ds='TaiwanStockInstitutionalInvestorsBuySell' AND EXISTS(SELECT 1 FROM institutional WHERE symbol=sym AND date=day AND trust_buy IS NOT NULL AND trust_sell IS NOT NULL AND foreign_buy IS NOT NULL AND foreign_sell IS NOT NULL AND dealer_buy IS NOT NULL AND dealer_sell IS NOT NULL) THEN 'fetched'
 WHEN ds='TaiwanStockTradingDailyReport' AND EXISTS(SELECT 1 FROM broker_branch_days WHERE symbol=sym AND date=day) THEN 'fetched'
 ELSE coalesce((SELECT state FROM trading_gap_absence(ds,sym,day)),'') END
$$;
