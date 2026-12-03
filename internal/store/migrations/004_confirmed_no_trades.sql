-- A missing concentration row remains missing unless the original price source
-- explicitly reports zero shares, zero money AND zero trades. This view derives
-- a zero net flow without inventing a downloaded broker record. A later price
-- correction automatically invalidates the inference.
CREATE INDEX prices_no_trades ON prices(symbol,date) WHERE volume=0 AND amount=0;
CREATE VIEW effective_broker_daily AS
 SELECT symbol,date,top_buy,top_sell,top_k,source,revision,false AS confirmed_no_trades
 FROM broker_daily
 UNION ALL
 SELECT p.symbol,p.date,0::bigint,0::bigint,15,
        'derived:finmind-confirmed-no-trades',p.revision,true
 FROM prices p
 JOIN raw_data r ON r.source='finmind' AND r.dataset='prices'
   AND r.symbol=p.symbol AND r.date=p.date
 WHERE p.source='finmind' AND p.volume=0 AND p.amount=0
   AND r.payload @> jsonb_build_array(jsonb_build_object(
     'stock_id',p.symbol,'date',p.date::text,
     'Trading_Volume',0,'Trading_money',0,'Trading_turnover',0))
   AND NOT EXISTS(SELECT 1 FROM broker_daily b WHERE b.symbol=p.symbol AND b.date=p.date);

-- Raw evidence can change even when the normalized price values do not.
CREATE TRIGGER price_evidence_analysis_refresh AFTER INSERT OR UPDATE OF payload ON raw_data
 FOR EACH ROW WHEN(NEW.source='finmind' AND NEW.dataset='prices')
 EXECUTE FUNCTION request_finmind_analysis();
