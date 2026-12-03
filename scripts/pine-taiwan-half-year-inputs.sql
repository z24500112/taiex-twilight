-- Snapshot public data used by the two FH issuers and the TSMC chart.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT jsonb_build_object(
  'through', '2026-12-02',
  'instruments', (SELECT jsonb_agg(to_jsonb(i) ORDER BY symbol) FROM instruments i WHERE symbol IN ('2330','2317','6488')),
  'market_periods', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY symbol,from_date,market),'[]') FROM market_periods p
    WHERE symbol IN ('2330','2317','6488') AND from_date<='2026-12-02'),
  'prices', (SELECT jsonb_agg(to_jsonb(p) ORDER BY symbol,date) FROM prices p
    WHERE symbol IN ('2330','2317','6488') AND date<='2026-12-02'),
  'records', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY dataset,symbol,date,record_key),'[]') FROM dataset_records r
    WHERE date<='2026-12-02' AND ((symbol='2330' AND dataset IN ('TaiwanStockPrice','TaiwanStockBlockTrade'))
      OR (symbol IN ('2317','6488') AND dataset='TaiwanStockBalanceSheet'))),
  'publications', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY symbol,period,record_key,revision),'[]') FROM research_publications p
    WHERE dataset='TaiwanStockBalanceSheet' AND symbol IN ('2317','6488') AND period<='2026-12-02'
      AND available_at<'2026-12-03T00:00:00+08:00'),
  'coverage', (SELECT coalesce(jsonb_agg(jsonb_build_object('symbol',symbol,'dataset',dataset,'start_date',start_date,
    'end_date',end_date,'source',source,'status',status,'rows',rows) ORDER BY symbol,start_date,end_date),'[]') FROM coverage
    WHERE dataset='TaiwanStockBlockTrade' AND source='finmind' AND symbol IN ('','2330') AND start_date<='2026-12-02'),
  'events', (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY start_date,resume_date,id),'[]') FROM instrument_events e
    WHERE symbol='2330' AND start_date<='2026-12-02' AND observed_on<='2026-12-02'),
  'calendar', (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY date,market),'[]') FROM calendar c
    WHERE date BETWEEN (SELECT min(date)-31 FROM prices WHERE symbol='2330') AND '2026-12-31'),
  'sessions', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY date),'[]') FROM market_calendar m
    WHERE date BETWEEN (SELECT min(date)-31 FROM prices WHERE symbol='2330') AND '2026-12-31'),
  'holidays', (SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY date),'[]') FROM market_holidays h
    WHERE date BETWEEN (SELECT min(date)-31 FROM prices WHERE symbol='2330') AND '2026-12-31'),
  'registered_overrides', (SELECT count(*) FROM pine_data_series WHERE function_name='financial'
    AND symbol IN ('TWSE:2317','TWSE_DLY:2317','TPEX:6488') AND period='FH' AND field IN
    ('TOTAL_CURRENT_ASSETS','TOTAL_CURRENT_LIABILITIES','TOTAL_INVENTORY','TOTAL_ASSETS','TOTAL_EQUITY',
     'MINORITY_INTEREST','CURRENT_RATIO','QUICK_RATIO','EQUITY_TO_ASSET'))
);
COMMIT;
