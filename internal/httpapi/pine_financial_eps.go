package httpapi

import _ "embed"

//go:embed pine_tsmc_financial_eps.json
var pineTSMCFinancialEPSJSON string

//go:embed pine_tsmc_diluted_share_bases.json
var pineTSMCDilutedShareBasesJSON string

func pineTSMCFinancialField(field, period string) (component, unit string) {
	if period == "FH" {
		return "", ""
	}
	switch field {
	case "EARNINGS_PER_SHARE_BASIC":
		return "EPS", "TWD/share"
	case "EARNINGS_PER_SHARE_DILUTED", "EARNINGS_PER_SHARE":
		return "DilutedEPS", "TWD/share"
	case "BASIC_SHARES_OUTSTANDING":
		return "BasicShares", "shares"
	case "DILUTED_SHARES_OUTSTANDING":
		return "DilutedShares", "shares"
	case "NET_INCOME", "DILUTED_NET_INCOME":
		return "NetIncome", "TWD"
	default:
		return "", ""
	}
}

// Match the issuer's earnings against the site's quarterly statements before
// using the corresponding share counts. The financial series for Q4 uses the
// reconstruction recorded in the filing data when no quarterly denominator
// was disclosed. This is separate from point-in-time request.earnings.
const pineTSMCEPSPeriods = pineFinancialRows + `,
  local_components AS (
    SELECT date,payload->>'type' AS component,min((payload->>'value')::numeric) AS amount
    FROM dataset_records
    WHERE symbol=$1 AND dataset=$4 AND date<$2::date AND date=(date_trunc('quarter',date)+interval '3 months - 1 day')::date
      AND payload->>'stock_id'=$1 AND payload->>'date'=to_char(date,'YYYY-MM-DD')
      AND payload->>'type' IN ('EquityAttributableToOwnersOfParent','EPS') AND jsonb_typeof(payload->'value')='number'
    GROUP BY date,component HAVING count(DISTINCT (payload->>'value')::numeric)=1
  ), local_quarters AS (
    SELECT date,max(amount) FILTER(WHERE component='EquityAttributableToOwnersOfParent') AS profit,
      max(amount) FILTER(WHERE component='EPS') AS basic_eps
    FROM local_components GROUP BY date
  ), local_years AS (
    SELECT (date_trunc('year',date)+interval '1 year - 1 day')::date AS date,sum(profit) AS profit,
      sum(profit) FILTER (WHERE extract(month FROM date)<>12) AS nine_month_profit
    FROM local_quarters GROUP BY 1 HAVING count(profit)=4
  ), verified_filings AS (
    SELECT f.*,q.basic_eps,y.nine_month_profit
    FROM jsonb_to_recordset($9::jsonb) AS f(date date,period text,statement text,accepted_at timestamptz,earnings_thousands_twd numeric,
      basic_weighted_shares_thousands numeric,diluted_weighted_shares_thousands numeric,
      disclosed_basic_eps numeric,disclosed_diluted_eps numeric,issued_shares_thousands numeric,
      nine_month_earnings_thousands_twd numeric,nine_month_basic_weighted_shares_thousands numeric)
    LEFT JOIN local_quarters q ON q.date=f.date
    LEFT JOIN local_years y ON y.date=f.date
    WHERE f.accepted_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') AND f.accepted_at<=now()
      AND f.earnings_thousands_twd*1000=CASE WHEN f.period='FY' THEN y.profit ELSE q.profit END
  ), verified_values AS (
    SELECT f.date,CASE $5
      WHEN 'NetIncome' THEN f.earnings_thousands_twd*1000
      WHEN 'BasicShares' THEN 1000*coalesce(f.basic_weighted_shares_thousands,shares.quarter)
      WHEN 'DilutedShares' THEN 1000*coalesce(basis.weighted_shares_thousands,f.diluted_weighted_shares_thousands,shares.quarter)
      ELSE coalesce(
        calc.quarter_eps,
        f.earnings_thousands_twd/nullif(CASE
          WHEN $5='EPS' OR (f.period='FY' AND f.disclosed_basic_eps=f.disclosed_diluted_eps)
            THEN f.basic_weighted_shares_thousands
          ELSE f.diluted_weighted_shares_thousands END,0),
        CASE WHEN $5='EPS' AND f.period='FQ' AND extract(month FROM f.date)=12
          AND f.nine_month_basic_weighted_shares_thousands IS NULL THEN f.basic_eps
          WHEN $5='DilutedEPS' THEN f.disclosed_diluted_eps END)
      END AS amount
    FROM verified_filings f
    LEFT JOIN verified_filings y ON y.date=f.date AND y.period='FY' AND f.period='FQ'
    -- Some Pine quarterly share-count observations select a different column of
    -- the same filing from diluted EPS. Apply only the basis known by this cutoff.
    LEFT JOIN LATERAL (
      SELECT b.weighted_shares_thousands FROM jsonb_to_recordset($10::jsonb)
        AS b(fiscal_end date,statement text,observed_on date,weighted_shares_thousands numeric)
      WHERE $5='DilutedShares' AND $6='FQ' AND f.period='FQ' AND b.fiscal_end=f.date AND b.statement=f.statement
        AND b.observed_on<=least($2::date,(now() AT TIME ZONE 'Asia/Taipei')::date)
      ORDER BY b.observed_on DESC LIMIT 1
    ) basis ON true
    CROSS JOIN LATERAL (
      SELECT CASE WHEN f.nine_month_earnings_thousands_twd*1000=f.nine_month_profit
        THEN y.earnings_thousands_twd/nullif(y.basic_weighted_shares_thousands,0)
          - f.nine_month_earnings_thousands_twd/nullif(f.nine_month_basic_weighted_shares_thousands,0)
        ELSE f.earnings_thousands_twd/nullif(f.issued_shares_thousands,0) END AS quarter_eps
    ) calc
    CROSS JOIN LATERAL (
      SELECT coalesce(f.issued_shares_thousands,f.earnings_thousands_twd/nullif(calc.quarter_eps,0)) AS quarter
    ) shares
    WHERE f.period=CASE WHEN $6='TTM' THEN 'FQ' ELSE $6 END
  ), trailing_values AS (
    SELECT q.date,CASE WHEN $5 IN ('EPS','DilutedEPS')
      THEN round(q.amount,5)+round(p1.amount,5)+round(p2.amount,5)+round(p3.amount,5)
      ELSE q.amount+p1.amount+p2.amount+p3.amount END AS amount
    FROM verified_values q
    JOIN verified_values p1 ON p1.date=date_trunc('month',q.date)-interval '2 months 1 day'
    JOIN verified_values p2 ON p2.date=date_trunc('month',q.date)-interval '5 months 1 day'
    JOIN verified_values p3 ON p3.date=date_trunc('month',q.date)-interval '8 months 1 day'
    WHERE $6='TTM'
  ), filed_eps AS (
    SELECT date,CASE WHEN $5 IN ('EPS','DilutedEPS') THEN round(amount,4) ELSE amount END AS amount
    FROM verified_values WHERE $6<>'TTM'
    UNION ALL
    -- The sampled trailing series rounds the sum of five-decimal quarters
    -- to four decimals. The exact halfway value with an even retained digit
    -- is the case where PostgreSQL's usual rounding needs adjustment.
    SELECT date,CASE WHEN $5 NOT IN ('EPS','DilutedEPS') THEN amount
      WHEN abs(mod(amount,0.0002))=0.00005 THEN trunc(amount,4)
      ELSE round(amount,4) END
    FROM trailing_values
  ), selected_eps AS (
    SELECT date,amount,true AS fiscal_close FROM filed_eps WHERE amount IS NOT NULL
    UNION ALL
    SELECT date,r.amount,false
    FROM (SELECT date,amount,rank() OVER (PARTITION BY date ORDER BY priority) AS preferred FROM periods) r
    WHERE $6<>'TTM' AND r.preferred=1 AND NOT EXISTS (
      SELECT 1 FROM filed_eps f WHERE f.date=r.date AND f.amount IS NOT NULL
    )
  )`

const pineTSMCFinancialEPS = pineTSMCEPSPeriods + `
  SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',r.amount::double precision,bar.date
  FROM selected_eps r CROSS JOIN LATERAL (
    SELECT date FROM prices WHERE symbol=$1 AND date<=r.date AND date>=date_trunc('month',r.date)-interval '2 months'
    ORDER BY date DESC LIMIT 1
  ) bar WHERE r.fiscal_close
  UNION ALL
  SELECT (bar.date + time '09:00') AT TIME ZONE 'Asia/Taipei',r.amount::double precision,bar.date
  FROM selected_eps r CROSS JOIN LATERAL (
    SELECT date FROM prices WHERE symbol=$1 AND date>r.date AND date<=$2::date ORDER BY date LIMIT 1
  ) bar WHERE NOT r.fiscal_close
`
