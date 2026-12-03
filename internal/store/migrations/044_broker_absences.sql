-- A dated observation without an effective start applies only to its observation day.
-- Actual turnover takes precedence over a stale suspension or listing event.
CREATE FUNCTION broker_day_absence(sym text, target date)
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
 THEN ''
 WHEN EXISTS(SELECT 1 FROM instruments WHERE symbol=sym AND listed_on>target) THEN 'unlisted'
 WHEN EXISTS(SELECT 1 FROM instruments WHERE symbol=sym AND delisted_on<=target) THEN 'delisted'
 WHEN EXISTS(SELECT 1 FROM instrument_events ev WHERE ev.symbol=sym AND ev.kind='suspension'
 AND ((ev.start_date IS NULL AND ev.observed_on=target AND (ev.resume_date IS NULL OR target<ev.resume_date))
 OR (ev.start_date<=target AND (target<ev.resume_date OR (ev.resume_date IS NULL AND target<=greatest(ev.start_date,ev.observed_on)))))
 ) THEN 'suspended'
 WHEN EXISTS(SELECT 1 FROM market_holidays WHERE date=target)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=target AND market='all' AND NOT is_open) THEN 'closed'
 WHEN EXISTS(SELECT 1 FROM effective_broker_daily WHERE symbol=sym AND date=target AND confirmed_no_trades) THEN 'no_trades'
 ELSE '' END
$$;

CREATE INDEX broker_release_missing_items ON job_items(job_id,id)
 WHERE dataset='TaiwanStockBrokerDailyConcentration' AND (state='no_data' OR
 (state='pending' AND retry_kind IN ('publication','source_missing')));

ALTER FUNCTION postclose_gap_evidence(text,text,date) RENAME TO postclose_dataset_evidence;
CREATE FUNCTION postclose_gap_evidence(ds text,sym text,day date) RETURNS text LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN ds='TaiwanStockBrokerDailyConcentration' AND sym<>'' THEN coalesce(
  (SELECT 'fetched'::text FROM broker_daily WHERE symbol=sym AND date=day),
  (SELECT state FROM broker_day_absence(sym,day)),'')
 ELSE postclose_dataset_evidence(ds,sym,day) END
$$;
