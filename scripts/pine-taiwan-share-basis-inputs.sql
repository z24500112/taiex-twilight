-- Read the issuer balance-sheet inputs used to calculate outstanding shares.
BEGIN READ ONLY;

SELECT json_build_object(
  'source', 'Read-only site PostgreSQL dataset_records',
  'records', (SELECT json_agg(r ORDER BY r.symbol,r.date,r.record_key) FROM (
    SELECT dataset,symbol,date,record_key,payload,revision
    FROM dataset_records
    WHERE symbol IN ('2317','6488') AND dataset='TaiwanStockBalanceSheet'
      AND date BETWEEN '2022-03-31' AND '2026-09-30'
      AND payload->>'type' IN (
        'CapitalStock','OrdinaryShare','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'
      )
  ) r)
);

ROLLBACK;
