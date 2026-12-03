-- Apply the existing strict no-trade rule to dated official price evidence.
-- No downloaded broker row is fabricated; the inference disappears when any
-- source value is revised or its raw evidence is removed.
CREATE OR REPLACE VIEW effective_broker_daily AS
 SELECT symbol,date,top_buy,top_sell,top_k,source,revision,false AS confirmed_no_trades
 FROM broker_daily
 UNION ALL
 SELECT p.symbol,p.date,0::bigint,0::bigint,15,
        'derived:finmind-confirmed-no-trades',p.revision,true
 FROM prices p JOIN raw_data r ON r.source='finmind' AND r.dataset='prices'
   AND r.symbol=p.symbol AND r.date=p.date
 WHERE p.source='finmind' AND p.volume=0 AND p.amount=0
   AND r.payload @> jsonb_build_array(jsonb_build_object('stock_id',p.symbol,'date',p.date::text,
     'Trading_Volume',0,'Trading_money',0,'Trading_turnover',0))
   AND NOT EXISTS(SELECT 1 FROM broker_daily b WHERE b.symbol=p.symbol AND b.date=p.date)
 UNION ALL
 SELECT p.symbol,p.date,0::bigint,0::bigint,15,
        'derived:'||p.source||'-confirmed-no-trades',greatest(p.revision,r.revision),true
 FROM prices p JOIN raw_data r ON r.source=p.source AND r.dataset='prices'
   AND r.symbol=p.symbol AND r.date=p.date
 WHERE p.source IN ('twse_official','tpex_official','tpex_psb_official')
   AND p.volume=0 AND p.amount=0
   AND r.payload->>'stock_id'=p.symbol AND r.payload->>'date'=p.date::text
   AND r.payload->>'成交股數'='0'
   AND coalesce(r.payload->>'成交金額',r.payload->>'成交金額(元)')='0'
   AND r.payload->>'成交筆數'='0'
   AND NOT EXISTS(SELECT 1 FROM broker_daily b WHERE b.symbol=p.symbol AND b.date=p.date);

CREATE TRIGGER official_evidence_analysis AFTER INSERT OR UPDATE OF payload ON raw_data
 FOR EACH ROW WHEN(NEW.dataset='prices' AND NEW.source IN ('twse_official','tpex_official','tpex_psb_official'))
 EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER official_evidence_removed_analysis AFTER DELETE ON raw_data
 FOR EACH ROW WHEN(OLD.dataset='prices' AND OLD.source IN ('twse_official','tpex_official','tpex_psb_official'))
 EXECUTE FUNCTION request_finmind_analysis();
CREATE TRIGGER official_evidence_quality AFTER INSERT OR UPDATE OF payload ON raw_data
 FOR EACH ROW WHEN(NEW.dataset='prices' AND NEW.source IN ('twse_official','tpex_official','tpex_psb_official'))
 EXECUTE FUNCTION request_quality_check();
CREATE TRIGGER official_evidence_removed_quality AFTER DELETE ON raw_data
 FOR EACH ROW WHEN(OLD.dataset='prices' AND OLD.source IN ('twse_official','tpex_official','tpex_psb_official'))
 EXECUTE FUNCTION request_quality_check();

INSERT INTO analysis_refresh(symbol,from_date)
 SELECT b.symbol,min(b.date) FROM effective_broker_daily b JOIN instruments i USING(symbol)
 WHERE i.kind='stock' AND b.confirmed_no_trades AND b.source LIKE 'derived:%official%'
 GROUP BY b.symbol
ON CONFLICT(symbol) DO UPDATE SET from_date=least(analysis_refresh.from_date,excluded.from_date);

INSERT INTO quality_refresh(symbol,from_date)
 SELECT b.symbol,min(b.date) FROM effective_broker_daily b JOIN instruments i USING(symbol)
 WHERE i.kind='stock' AND b.confirmed_no_trades AND b.source LIKE 'derived:%official%'
 GROUP BY b.symbol
ON CONFLICT(symbol) DO UPDATE SET from_date=least(quality_refresh.from_date,excluded.from_date);
