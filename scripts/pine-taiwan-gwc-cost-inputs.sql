-- Cash flows and the opening income statements used by the expense replay.
BEGIN READ ONLY;

SELECT json_build_object(
  'source', 'Read-only site PostgreSQL dataset_records',
  'symbol', '6488',
  'records', (SELECT json_agg(r ORDER BY r.date,r.record_key) FROM (
    SELECT dataset,symbol,date,record_key,payload,revision
    FROM dataset_records
    WHERE symbol='6488' AND date BETWEEN '2021-09-30' AND '2026-09-30'
      AND ((dataset='TaiwanStockCashFlowsStatement' AND payload->>'type' IN ('Depreciation','AmortizationExpense'))
        OR (date<'2022-01-01' AND dataset='TaiwanStockFinancialStatements'
          AND payload->>'type' IN ('Revenue','GrossProfit','CostOfGoodsSold','OperatingExpenses','OperatingIncome')))
  ) r),
  'prices', (SELECT json_agg(p ORDER BY p.date) FROM (VALUES (date '2021-09-30'),(date '2021-12-31')) q(date)
    CROSS JOIN LATERAL (SELECT symbol,date,close,volume,market FROM prices
      WHERE symbol='6488' AND date<=q.date ORDER BY date DESC LIMIT 1) p)
);

ROLLBACK;
