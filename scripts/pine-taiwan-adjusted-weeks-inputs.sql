-- Public inputs for the chart and request symbols, including periods before a suspension.
\if :{?through}
\else
  \set through '2026-11-24'
\endif
\if :{?symbols}
\else
  \set symbols '2330,3321'
\endif
SELECT (date_trunc('month', :'through'::date) + interval '1 month - 1 day')::date AS calendar_end \gset
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT jsonb_build_object(
  'verificationStart', '2021-01-01', 'through', :'through',
  'instruments', (SELECT jsonb_agg(to_jsonb(i) ORDER BY symbol) FROM instruments i WHERE symbol = ANY(string_to_array(:'symbols',','))),
  'market_periods', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY symbol,from_date,market),'[]') FROM market_periods p
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND from_date<=:'through'),
  'prices', (SELECT jsonb_agg(to_jsonb(p) ORDER BY symbol,date) FROM prices p
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND date BETWEEN '2021-01-01' AND :'through'),
  'dataset_records', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY dataset,symbol,date,record_key),'[]') FROM dataset_records r
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND date BETWEEN '2021-01-01' AND :'through'
      AND dataset IN ('TaiwanStockPrice','TaiwanStockBlockTrade','TaiwanStockSplitPrice','TaiwanStockParValueChange','TaiwanStockCapitalReductionReferencePrice','TaiwanStockDividendResult')),
  'coverage', (SELECT coalesce(jsonb_agg(jsonb_build_object('symbol',symbol,'dataset',dataset,'start_date',start_date,
    'end_date',end_date,'source',source,'status',status,'rows',rows) ORDER BY symbol,dataset,start_date,end_date),'[]') FROM coverage
    WHERE (symbol='' OR symbol = ANY(string_to_array(:'symbols',','))) AND source='finmind' AND end_date>='2021-01-01' AND start_date<=:'through'
      AND dataset IN ('TaiwanStockBlockTrade','TaiwanStockSplitPrice','TaiwanStockParValueChange','TaiwanStockDividendResult')),
  'instrument_events', (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY symbol,start_date,resume_date,id),'[]') FROM instrument_events e
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND start_date<=:'through' AND observed_on<=:'through'),
  'calendar', (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY date,market),'[]') FROM calendar c WHERE date BETWEEN '2020-12-01' AND :'calendar_end'),
  'market_calendar', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY date),'[]') FROM market_calendar m WHERE date BETWEEN '2020-12-01' AND :'calendar_end'),
  'market_holidays', (SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY date),'[]') FROM market_holidays h WHERE date BETWEEN '2020-12-01' AND :'calendar_end'),
  'official_minute_days', (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY symbol,date),'[]') FROM official_minute_days d
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND date BETWEEN '2021-01-01' AND :'through'),
  'official_minutes', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY symbol,date,minute,session),'[]') FROM official_minutes m
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND date BETWEEN '2021-01-01' AND :'through'),
  'sampled_minutes', (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY symbol,date,minute,session),'[]') FROM sampled_minutes m
    WHERE symbol = ANY(string_to_array(:'symbols',',')) AND date BETWEEN '2021-01-01' AND :'through'),
  'registered_split_overrides', (SELECT count(*) FROM pine_data_series
    WHERE function_name='splits' AND split_part(symbol,':',1) IN ('TWSE','TWSE_DLY','TPEX','TPEX_DLY')
      AND split_part(symbol,':',2) = ANY(string_to_array(:'symbols',',')))
);
COMMIT;
