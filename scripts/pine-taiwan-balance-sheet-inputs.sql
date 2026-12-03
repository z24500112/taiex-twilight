BEGIN READ ONLY;

WITH instruments_used AS (
  SELECT symbol,name,market,kind FROM instruments WHERE symbol IN ('2330','2317','6488','0050')
), records AS (
  SELECT r.dataset,r.symbol,r.date,r.record_key,r.payload,r.revision
  FROM dataset_records r JOIN instruments_used USING(symbol)
  WHERE r.dataset='TaiwanStockBalanceSheet' AND r.date <= DATE '2026-11-27'
    AND r.payload->>'type' IN ('CashAndCashEquivalents','Inventories','CurrentAssets','NoncurrentAssets',
      'TotalAssets','CurrentLiabilities','NoncurrentLiabilities','Liabilities','Equity','TotalLiabilitiesEquity',
      'CapitalSurplus','RetainedEarnings','NoncontrollingInterests','PropertyPlantAndEquipment','CurrentTaxLiabilities',
      'DeferredTaxAssets','RightOfUseAssets')
), fiscal_dates AS (
  SELECT DISTINCT symbol,date FROM records
), anchors AS (
  SELECT DISTINCT p.* FROM fiscal_dates q CROSS JOIN LATERAL (
    (SELECT symbol,date,close,volume,market FROM prices WHERE symbol=q.symbol AND date<=q.date
       AND date>=date_trunc('month',q.date)-interval '2 months' ORDER BY date DESC LIMIT 1)
    UNION ALL
    (SELECT symbol,date,close,volume,market FROM prices WHERE symbol=q.symbol AND date>q.date
       AND date<=DATE '2026-11-27' ORDER BY date LIMIT 1)
  ) p
)
SELECT json_build_object(
 'cutoff','2026-11-27',
 'instruments',(SELECT json_agg(i ORDER BY i.symbol) FROM instruments_used i),
 'market_periods',(SELECT coalesce(json_agg(p ORDER BY p.symbol,p.from_date),'[]') FROM
   (SELECT symbol,market,from_date,to_date FROM market_periods WHERE symbol IN (SELECT symbol FROM instruments_used) AND from_date<='2026-11-27') p),
 'records',(SELECT json_agg(r ORDER BY r.symbol,r.date,r.record_key) FROM records r),
 'prices',(SELECT json_agg(p ORDER BY p.symbol,p.date) FROM anchors p),
 'publications',(SELECT coalesce(json_agg(p ORDER BY p.symbol,p.period,p.record_key),'[]') FROM research_publications p
   JOIN records r ON (r.dataset,r.symbol,r.date,r.record_key,r.revision)=(p.dataset,p.symbol,p.period,p.record_key,p.revision)),
 'registered_overrides',(SELECT count(*) FROM pine_data_series WHERE function_name='financial' AND
   symbol IN ('TWSE:2330','TWSE_DLY:2330','TWSE:2317','TWSE_DLY:2317','TPEX:6488','TWSE:0050','TWSE_DLY:0050'))
);
ROLLBACK;
