-- Candidate gaps for periodic data. Trading in a period establishes a research
-- candidate, not a legal disclosure obligation or verified publication date.
\set ON_ERROR_STOP on
SET statement_timeout='8min';
CREATE TEMP TABLE period_prices AS
 SELECT p.symbol,p.date,i.market,i.name,i.kind FROM prices p JOIN instruments i USING(symbol)
 WHERE p.date BETWEEN '2021-11-07' AND '2026-11-06';
CREATE INDEX ON period_prices(symbol,date);
CREATE TEMP TABLE period_present AS
 SELECT DISTINCT dataset,symbol,CASE WHEN dataset='TaiwanStockHoldingSharesPer'
 THEN (date_trunc('week',date)+interval '4 days')::date ELSE date END AS date FROM dataset_records WHERE dataset IN
 ('TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement','TaiwanStockFinancialStatements','TaiwanStockMonthRevenue','TaiwanStockHoldingSharesPer','TaiwanStockWeekPrice','TaiwanStockMonthPrice')
 AND date BETWEEN '2021-11-01' AND '2026-11-06';
CREATE UNIQUE INDEX ON period_present(dataset,symbol,date);
CREATE TEMP TABLE period_listing AS SELECT i.symbol,min(e.start_date) AS market_listed
 FROM instruments i JOIN instrument_events e ON e.symbol=i.symbol AND e.kind='listing'
 AND e.source=CASE i.market WHEN 'twse' THEN 'twse-companies' WHEN 'tpex' THEN 'tpex-companies' ELSE 'emerging-companies' END
 GROUP BY i.symbol;
CREATE TEMP TABLE period_candidates AS
 SELECT DISTINCT symbol,name,kind,market,ds.dataset,
 (date_trunc('quarter',date)+interval '3 months -1 day')::date AS period,
 (date_trunc('quarter',date)+interval '3 months -1 day')::date AS source_date
 FROM period_prices CROSS JOIN(VALUES ('TaiwanStockBalanceSheet'),('TaiwanStockCashFlowsStatement'),('TaiwanStockFinancialStatements'))ds(dataset)
 WHERE kind='stock' AND date<'2026-10-01'
 UNION ALL
 SELECT DISTINCT symbol,name,kind,market,'TaiwanStockMonthRevenue',date_trunc('month',date)::date,
 (date_trunc('month',date)+interval '1 month')::date
 FROM period_prices WHERE kind='stock' AND date<'2026-11-01'
 UNION ALL
 SELECT DISTINCT symbol,name,kind,market,'TaiwanStockHoldingSharesPer',
 (date_trunc('week',date)+interval '4 days')::date,
 (date_trunc('week',date)+interval '4 days')::date
 FROM period_prices;
INSERT INTO period_candidates
 SELECT DISTINCT symbol,name,kind,market,'TaiwanStockWeekPrice',date_trunc('week',date)::date,date_trunc('week',date)::date
 FROM period_prices
 UNION ALL
 SELECT DISTINCT symbol,name,kind,market,'TaiwanStockMonthPrice',date_trunc('month',date)::date,date_trunc('month',date)::date
 FROM period_prices WHERE date<'2026-11-01';
CREATE TEMP TABLE period_gaps AS
 SELECT c.*,
 CASE WHEN c.market IN ('twse','tpex') AND c.period<l.market_listed THEN '轉入目前市場前的期別，歷史適用性與資料涵蓋待確認'
 WHEN dataset IN ('TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement','TaiwanStockFinancialStatements')
 AND period='2026-09-30' THEN '本期資料仍待來源提供；不推定已公布'
 WHEN dataset='TaiwanStockMonthRevenue' AND period='2026-10-01' THEN '本期資料仍待來源提供；不推定已公布'
 WHEN market='emerging' AND dataset IN ('TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement','TaiwanStockFinancialStatements')
 THEN '興櫃報表頻率／來源涵蓋待核對，不假定每季必有報表'
 ELSE '該期曾有行情，但此資料集未保存該期資料；適用性及來源仍待核對' END AS reason
 FROM period_candidates c LEFT JOIN period_listing l USING(symbol)
 WHERE NOT EXISTS(SELECT 1 FROM period_present p WHERE p.dataset=c.dataset AND p.symbol=c.symbol AND p.date=c.source_date);
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),
 'method','Candidate periodic gaps based on trading presence. Missing periods do not establish a publication obligation; partial statements and announcement timestamps need separate evidence.',
 'summary',(SELECT jsonb_agg(t) FROM(SELECT dataset,reason,count(*) AS candidate_periods,count(DISTINCT symbol) AS symbols FROM period_gaps GROUP BY dataset,reason ORDER BY dataset,reason)t),
 'gaps',(SELECT jsonb_agg(t) FROM(SELECT symbol,name,kind,market,dataset,reason,count(*) AS periods,array_agg(period ORDER BY period) AS missing_periods FROM period_gaps GROUP BY symbol,name,kind,market,dataset,reason ORDER BY dataset,symbol,reason)t)));
