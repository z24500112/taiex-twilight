-- Read-only replay inputs for the existing stock statements and fiscal anchors.
BEGIN READ ONLY;

WITH records AS (
  SELECT dataset,symbol,date,record_key,payload,revision
  FROM dataset_records
  WHERE symbol IN ('2317','6488') AND date BETWEEN '2022-03-31' AND '2026-09-30'
    AND dataset IN ('TaiwanStockFinancialStatements','TaiwanStockBalanceSheet')
    AND payload->>'type' IN ('Revenue','GrossProfit','OperatingIncome','PreTaxIncome',
      'EquityAttributableToOwnersOfParent','TotalNonoperatingIncomeAndExpense','CostOfGoodsSold',
      'OperatingExpenses','TotalAssets','Liabilities','Equity','NoncontrollingInterests',
      'TotalLiabilitiesEquity','EPS')
), quarters AS (
  SELECT DISTINCT symbol,date FROM records
), anchors AS (
  SELECT DISTINCT p.* FROM quarters q CROSS JOIN LATERAL (
    (SELECT symbol,date,close,volume,market FROM prices
      WHERE symbol=q.symbol AND date<=q.date AND date>=date_trunc('month',q.date)-interval '2 months'
      ORDER BY date DESC LIMIT 1)
    UNION ALL
    (SELECT symbol,date,close,volume,market FROM prices
      WHERE symbol=q.symbol AND date>q.date AND date<='2026-11-24' ORDER BY date LIMIT 1)
  ) p
)
SELECT json_build_object(
  'source','Read-only site PostgreSQL dataset_records and prices',
  'cutoff','2026-11-24',
  'records',(SELECT json_agg(r ORDER BY r.symbol,r.dataset,r.date,r.record_key) FROM records r),
  'prices',(SELECT json_agg(p ORDER BY p.symbol,p.date) FROM anchors p),
  'existing_publications',(SELECT count(*) FROM records r JOIN research_publications p
    ON (p.dataset,p.symbol,p.period,p.record_key,p.revision)=(r.dataset,r.symbol,r.date,r.record_key,r.revision)),
  'registered_overrides',(SELECT count(*) FROM pine_data_series
    WHERE function_name='financial' AND symbol IN ('TWSE:2317','TWSE_DLY:2317','TPEX:6488'))
);

ROLLBACK;
