package httpapi

// The Taiwan cash-flow source reports TWD and usually publishes YTD totals.
// A dated revision alone does not establish the duration of its reported value.
const pineCashFlowPeriods = `
  WITH filings AS (
    SELECT f.symbol,f.period,(f.cash_flow->>'period_months')::int AS months,
      (f.cash_flow->>'fiscal_year_end_month')::int AS year_end,
      to_jsonb(1000*(f.cash_flow->'thousands_twd'->>$5::text)::numeric) AS amount
    FROM jsonb_to_recordset($7::jsonb) AS f(symbol text,period date,accepted_et timestamptz,cash_flow jsonb)
    WHERE $3='TWSE' AND f.symbol=$1 AND f.cash_flow->'thousands_twd' ? $5
      AND f.accepted_et<=now() AND f.accepted_et < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei')
  ), disclosed AS (
    SELECT r.date,(r.payload->>'value')::numeric AS amount,
      COALESCE(f.months,CASE WHEN p.evidence->>'period_months' IN ('3','6','9','12')
        THEN (p.evidence->>'period_months')::int END) AS months,
      COALESCE(f.year_end,CASE WHEN p.evidence->>'fiscal_year_end_month' ~ '^([1-9]|1[0-2])$'
        THEN (p.evidence->>'fiscal_year_end_month')::int END) AS year_end
    FROM dataset_records r LEFT JOIN research_publications p
      ON p.dataset=r.dataset AND p.symbol=r.symbol AND p.period=r.date AND p.record_key=r.record_key AND p.revision=r.revision
      AND p.available_at>=p.published_at AND p.source_url<>'' AND p.available_at<=now()
      AND p.available_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei')
      AND COALESCE(p.evidence->>'currency','TWD')='TWD' AND COALESCE(p.evidence->>'unit','TWD')='TWD'
    LEFT JOIN filings f ON f.symbol=r.symbol AND f.period=r.date
      AND r.payload->>'stock_id'=f.symbol AND r.payload->>'date'=to_char(f.period,'YYYY-MM-DD')
      AND r.payload->'value'=f.amount
    WHERE r.symbol=$1 AND r.date<$2::date AND r.dataset=$4 AND r.payload->>'type'=$5
      AND (p.revision IS NOT NULL OR f.symbol IS NOT NULL)
      AND jsonb_typeof(r.payload->'value')='number'
      AND r.date=(date_trunc('month',r.date)+interval '1 month - 1 day')::date
      AND COALESCE(r.payload->>'currency','TWD')='TWD' AND COALESCE(r.payload->>'unit','TWD')='TWD'
  ), statements AS (
    SELECT date,months,year_end,mod(extract(month FROM date)::int-year_end+11,12)+1 AS fiscal_month,
      CASE WHEN min(amount)=max(amount) THEN min(amount) END AS amount
    FROM disclosed WHERE months IS NOT NULL AND year_end IS NOT NULL GROUP BY date,months,year_end
    HAVING mod(extract(month FROM date)::int-year_end+12,3)=0
  ), quarter_candidates AS (
    SELECT date,year_end,fiscal_month,amount,1 AS priority FROM statements WHERE months=3
    UNION ALL
    SELECT s.date,s.year_end,s.fiscal_month,s.amount-p.amount,2
    FROM statements s JOIN statements p ON p.year_end=s.year_end AND p.months=s.months-3
      AND p.fiscal_month=p.months AND p.date=date_trunc('month',s.date)-interval '2 months 1 day'
    WHERE s.fiscal_month=s.months AND s.months>3
  ), quarters AS (
    SELECT DISTINCT ON(date,year_end) date,year_end,fiscal_month,amount
    FROM quarter_candidates ORDER BY date,year_end,priority
  ), sums AS (
    SELECT q.*,q.amount+p1.amount AS half_amount,q.amount+p1.amount+p2.amount+p3.amount AS full_amount
    FROM quarters q
    LEFT JOIN quarters p1 ON p1.year_end=q.year_end AND p1.date=date_trunc('month',q.date)-interval '2 months 1 day'
    LEFT JOIN quarters p2 ON p2.year_end=q.year_end AND p2.date=date_trunc('month',q.date)-interval '5 months 1 day'
    LEFT JOIN quarters p3 ON p3.year_end=q.year_end AND p3.date=date_trunc('month',q.date)-interval '8 months 1 day'
  ), half_candidates AS (
    SELECT date,year_end,fiscal_month,amount,1 AS priority FROM statements WHERE months=6 AND fiscal_month IN (6,12)
    UNION ALL
    SELECT s.date,s.year_end,s.fiscal_month,s.amount-p.amount,2 FROM statements s JOIN statements p
      ON p.year_end=s.year_end AND p.months=6 AND p.date=date_trunc('month',s.date)-interval '5 months 1 day'
    WHERE s.fiscal_month=12 AND s.months=12
    UNION ALL
    SELECT date,year_end,fiscal_month,half_amount,3 FROM sums WHERE fiscal_month IN (6,12) AND half_amount IS NOT NULL
  ), halves AS (
    SELECT DISTINCT ON(date,year_end) date,year_end,fiscal_month,amount FROM half_candidates ORDER BY date,year_end,priority
  ), periods AS (
    SELECT date,1 AS priority,amount FROM quarters WHERE $6='FQ'
    UNION ALL SELECT date,1,amount FROM halves WHERE $6='FH'
    UNION ALL SELECT date,1,amount FROM statements WHERE months=12 AND ($6='TTM' OR ($6='FY' AND fiscal_month=12))
    UNION ALL SELECT h.date,2,h.amount+p.amount FROM halves h JOIN halves p
      ON p.year_end=h.year_end AND p.date=date_trunc('month',h.date)-interval '5 months 1 day'
      WHERE $6='TTM' OR ($6='FY' AND h.fiscal_month=12)
    UNION ALL SELECT date,3,full_amount FROM sums WHERE full_amount IS NOT NULL AND ($6='TTM' OR ($6='FY' AND fiscal_month=12))
    UNION ALL
    SELECT y.date,4,fy.amount+y.amount-prior.amount
    FROM statements y
    JOIN statements prior ON prior.year_end=y.year_end AND prior.months=y.months AND prior.fiscal_month=prior.months
      AND prior.date=date_trunc('month',y.date)-interval '11 months 1 day'
    JOIN statements fy ON fy.year_end=y.year_end AND fy.months=12 AND fy.fiscal_month=12
      AND fy.date=date_trunc('month',y.date)-make_interval(months=>y.months-1)-interval '1 day'
    WHERE $6='TTM' AND y.fiscal_month=y.months AND y.months IN (3,6,9)
      AND y.amount IS NOT NULL AND prior.amount IS NOT NULL AND fy.amount IS NOT NULL
  )`

// The TWSE:2330 FQ, FY and TTM cash-flow captures place the new value on the
// last regular trading bar of the fiscal quarter, including quarter-end holidays.
const pineCashFlowFiscalClose = pineFinancialProjection + pineLastFiscalTradingBar

// The last trading day of the fiscal period: the symbol's last price in the
// period, or the exchange's last open day when the site holds no price for the
// period (a statement older than the site's price history, which TradingView
// still plots on its own bars).
const pineLastFiscalTradingBar = `
    SELECT date FROM (
      SELECT date FROM prices WHERE symbol=$1 AND date<=r.date AND date>=date_trunc('month',r.date)-interval '2 months'
      UNION ALL
      SELECT c.date FROM market_calendar c WHERE c.is_open AND c.date<=r.date AND c.date>=date_trunc('month',r.date)-interval '2 months'
        AND NOT EXISTS (SELECT 1 FROM prices p WHERE p.symbol=$1 AND p.date<=r.date AND p.date>=date_trunc('month',r.date)-interval '2 months')
    ) days ORDER BY date DESC LIMIT 1
  ) bar WHERE r.preferred=1
`
