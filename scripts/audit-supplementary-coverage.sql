-- Supplemental daily rows are candidate omissions, not proved obligations.
-- Eligibility (margin/day-trading/PER) and historical market changes need
-- independent evidence; absence is not zero activity.
\set ON_ERROR_STOP on
SET statement_timeout='10min';
SET work_mem='64MB';
CREATE TEMP TABLE supplemental_prices AS
 SELECT p.symbol,p.date,p.market,i.kind,i.name FROM prices p JOIN instruments i USING(symbol)
 WHERE p.date BETWEEN '2021-11-07' AND '2026-11-06';
CREATE INDEX ON supplemental_prices(symbol,date);
ANALYZE supplemental_prices;
CREATE TEMP TABLE supplemental_lifecycle AS
 SELECT i.symbol,p.first_price,e.market_listed FROM instruments i
 LEFT JOIN LATERAL(SELECT min(date) first_price FROM prices WHERE symbol=i.symbol)p ON true
 LEFT JOIN LATERAL(SELECT min(start_date) market_listed FROM instrument_events WHERE symbol=i.symbol AND kind='listing'
 AND source=CASE i.market WHEN 'twse' THEN 'twse-companies' WHEN 'tpex' THEN 'tpex-companies' ELSE 'emerging-companies' END)e ON true;
CREATE UNIQUE INDEX ON supplemental_lifecycle(symbol);
CREATE TEMP TABLE supplemental_candidates(dataset text,symbol text,date date,market text,kind text,name text,reason text);
DO $audit$ DECLARE ds text; BEGIN
 FOREACH ds IN ARRAY ARRAY['TaiwanStockPriceAdj','TaiwanStockMarketValue','TaiwanStockPriceLimit',
 'TaiwanStockPER','TaiwanStock10Year','TaiwanStockMarginPurchaseShortSale','TaiwanStockMarginMaintenance',
 'TaiwanDailyShortSaleBalances','TaiwanStockLoanCollateralBalance','TaiwanStockDayTrading','TaiwanStockAfterHoursFixedPriceTrading'] LOOP
 INSERT INTO supplemental_candidates
 SELECT ds,p.symbol,p.date,p.market,p.kind,p.name,
 CASE WHEN ds='TaiwanStockPriceAdj' AND p.date=l.first_price THEN '來源未提供此標的最早保存行情日的還原價格；不自行推算還原因子'
 WHEN p.market IN('twse','tpex') AND p.date<l.market_listed THEN '目前市場掛牌前的資料；前市場適用性與來源涵蓋另行核對'
 WHEN p.market='emerging' THEN '興櫃適用性／來源涵蓋待確認，未推定每個交易日應有此資料'
 WHEN ds='TaiwanStockPER' AND p.kind='etf' THEN 'ETF 不套用公司本益比；不當作須補資料'
 WHEN ds IN('TaiwanStockMarginPurchaseShortSale','TaiwanStockMarginMaintenance','TaiwanDailyShortSaleBalances',
 'TaiwanStockLoanCollateralBalance','TaiwanStockDayTrading','TaiwanStockAfterHoursFixedPriceTrading')
 THEN '該日未列入來源資料；須核對交易資格與是否有活動，不當作零值'
 WHEN ds='TaiwanStock10Year' THEN '來源十年線未提供；上市年資與來源涵蓋需另行核對'
 ELSE '已有正式行情，但此資料集未列出該股票日期；保留來源缺漏' END
 FROM supplemental_prices p JOIN supplemental_lifecycle l USING(symbol) WHERE NOT EXISTS
 (SELECT 1 FROM dataset_records r WHERE r.dataset=ds AND r.symbol=p.symbol AND r.date=p.date);
 END LOOP;
END $audit$;
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),
 'method','Presence-only candidate omissions. Absence does not establish eligibility or zero activity.',
 'summary',(SELECT jsonb_agg(t) FROM(SELECT dataset,reason,count(*) stock_days,count(DISTINCT symbol) symbols
 FROM supplemental_candidates GROUP BY dataset,reason ORDER BY dataset,reason)t),
 'gaps',(SELECT jsonb_agg(t) FROM(SELECT dataset,symbol,name,market,kind,reason,count(*) stock_days,
 array_agg(date ORDER BY date) missing_dates FROM supplemental_candidates
 GROUP BY dataset,symbol,name,market,kind,reason ORDER BY dataset,symbol,reason)t)));
