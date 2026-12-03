package httpapi

import (
	_ "embed"
	"encoding/json"
)

//go:embed pine_issuer_financial_eps.json
var pineIssuerEPSJSON []byte

//go:embed pine_issuer_share_basis.json
var pineIssuerShareBasisJSON []byte

// The capital-stock note gives shares remaining after retirements, in thousands.
// Both the capital balance and treasury holdings must match the site's balance sheet.
//
//go:embed pine_tsmc_common_shares.json
var pineTSMCCommonSharesJSON string

var pineIssuerEPSSources = func() map[string]json.RawMessage {
	var sources map[string]json.RawMessage
	if err := json.Unmarshal(pineIssuerEPSJSON, &sources); err != nil {
		panic(err)
	}
	return sources
}()

var pineIssuerShareBasisSources = func() map[string]json.RawMessage {
	var sources map[string]json.RawMessage
	if err := json.Unmarshal(pineIssuerShareBasisJSON, &sources); err != nil {
		panic(err)
	}
	return sources
}()

func pineIssuerEPSField(field, period string) (component, unit string) {
	switch period {
	case "FQ", "FH", "FY", "TTM":
	default:
		return "", ""
	}
	switch field {
	case "EARNINGS_PER_SHARE_BASIC":
		return "EPS", "TWD/share"
	case "EARNINGS_PER_SHARE_DILUTED":
		return "DilutedEPS", "TWD/share"
	case "EARNINGS_PER_SHARE":
		if period == "TTM" {
			return "DilutedEPS", "TWD/share"
		}
	case "BASIC_SHARES_OUTSTANDING":
		if period != "TTM" {
			return "BasicShares", "shares"
		}
	case "DILUTED_SHARES_OUTSTANDING":
		if period != "TTM" {
			return "DilutedShares", "shares"
		}
	case "DILUTED_NET_INCOME":
		if period == "FQ" {
			return "DilutedProfit", "TWD"
		}
	case "TOTAL_SHARES_OUTSTANDING":
		if period == "FQ" || period == "FY" {
			return "OutstandingShares", "shares"
		}
	}
	return "", ""
}

// Match the disclosed capital and treasury holdings to the same site's balance sheet.
const pineFiledOutstandingShares = `, issuer_share_facts AS (
    SELECT * FROM jsonb_to_recordset((SELECT notes FROM share_basis)) AS f(
      date date,available_at timestamptz,capital_field text,capital_twd numeric,treasury_shares numeric,
      par_twd numeric,issued_count_unit numeric,filed_issued_thousands numeric,
      q4_basic_uses_outstanding boolean,q4_dilution_from_ytd boolean,q4_diluted_eps_uses_basic_profit boolean)
    WHERE date<$2::date AND available_at<=now()
      AND available_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei')
  ), issuer_verified_share_inputs AS (
    SELECT f.date,e.field,min((r.payload->>'value')::numeric) AS amount
    FROM issuer_share_facts f
    CROSS JOIN LATERAL (VALUES (f.capital_field,f.capital_twd),
      ('NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',f.treasury_shares)) e(field,expected)
    JOIN dataset_records r ON r.dataset='TaiwanStockBalanceSheet' AND r.symbol=$1 AND r.date=f.date
      AND r.payload->>'type'=e.field AND r.payload->>'stock_id'=$1
      AND r.payload->>'date'=to_char(f.date,'YYYY-MM-DD') AND jsonb_typeof(r.payload->'value')='number'
    GROUP BY f.date,e.field,e.expected
    HAVING min((r.payload->>'value')::numeric)=e.expected AND max((r.payload->>'value')::numeric)=e.expected
  ), issuer_outstanding AS (
    SELECT s.date,coalesce(1000*s.filed_issued_thousands,
      round(cap.amount/nullif(s.par_twd*s.issued_count_unit,0))*s.issued_count_unit,
      cap.amount/nullif(s.par_twd,0))-treasury.amount AS shares
    FROM issuer_share_facts s
    JOIN issuer_verified_share_inputs cap ON cap.date=s.date AND cap.field=s.capital_field
    JOIN issuer_verified_share_inputs treasury ON treasury.date=s.date
      AND treasury.field='NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'
  )`

// The filing supplies the share counts and any dilution adjustment. The net
// income and every component quarter must still agree with the site's records.
// Use a disclosed share count when the filing's thousand-share presentation
// differs from dividing the balance-sheet capital by its par value.
const pineIssuerEPSPeriods = pineFinancialRows + `,
  issuer_income AS (
    SELECT date,min((payload->>'value')::numeric) AS profit
    FROM verified
    WHERE payload->>'type'='EquityAttributableToOwnersOfParent'
      AND payload->>'stock_id'=$1 AND payload->>'date'=to_char(date,'YYYY-MM-DD')
      AND evidence->>'period_months'='3' AND jsonb_typeof(payload->'value')='number'
      AND date=(date_trunc('quarter',date)+interval '3 months - 1 day')::date
    GROUP BY date HAVING count(DISTINCT (payload->>'value')::numeric)=1
  ), issuer_cumulative AS (
    SELECT date,profit,sum(profit) OVER y AS ytd,count(*) OVER y AS quarters
    FROM issuer_income WINDOW y AS (PARTITION BY extract(year FROM date) ORDER BY date)
  ), issuer_notes AS (
    SELECT f.*,s.profit/1000 AS profit,
      f.quarter IS NOT NULL AND 1000*(f.quarter->>'basic_profit')::numeric=s.profit AS matched_quarter,
      f.annual IS NOT NULL AND s.quarters=4 AND 1000*(f.annual->>'basic_profit')::numeric=s.ytd AS matched_annual,
      f.nine_month IS NOT NULL AND s.quarters=3 AND 1000*(f.nine_month->>'basic_profit')::numeric=s.ytd AS matched_nine
    FROM jsonb_to_recordset($9::jsonb) AS f(date date,available_at timestamptz,quarter jsonb,annual jsonb,nine_month jsonb,
      q4_basic_difference boolean,q4_basic_issued_thousands numeric)
    JOIN issuer_cumulative s USING(date)
    WHERE f.available_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') AND f.available_at<=now()
  ), issuer_disclosures AS (
    SELECT f.date,x.period,(x.note->>'diluted_profit')::numeric AS diluted_profit,
      (x.note->>'basic_shares')::numeric AS basic_shares,(x.note->>'diluted_shares')::numeric AS diluted_shares,
      (x.note->>'basic_profit')::numeric/nullif((x.note->>'basic_shares')::numeric,0) AS basic_eps,
      (x.note->>'diluted_profit')::numeric/nullif((x.note->>'diluted_shares')::numeric,0) AS diluted_eps
    FROM issuer_notes f CROSS JOIN LATERAL (VALUES
      ('FQ',f.quarter,f.matched_quarter),('FY',f.annual,f.matched_annual),('YTD',f.nine_month,f.matched_nine)
    ) x(period,note,matched) WHERE x.matched
  ), share_basis AS (SELECT coalesce(nullif($10::text,''),'[]')::jsonb AS notes)
` + pineFiledOutstandingShares + `, issuer_fourth_quarter AS (
    SELECT f.date,q.diluted_profit,coalesce(q.basic_shares,
      CASE WHEN a.basic_shares=n.basic_shares THEN a.basic_shares
        WHEN f.q4_basic_difference THEN f.profit/nullif(a.basic_eps-n.basic_eps,0) END) AS basic_shares,
      q.diluted_profit/nullif(q.diluted_eps,0) AS diluted_shares,
      CASE WHEN q.basic_shares IS NOT NULL THEN f.profit/nullif(q.basic_shares,0)
        WHEN a.basic_shares=n.basic_shares THEN f.profit/nullif(a.basic_shares,0)
        WHEN f.q4_basic_difference THEN a.basic_eps-n.basic_eps END AS basic_eps,
      CASE WHEN s.q4_diluted_eps_uses_basic_profit THEN q.diluted_eps*f.profit/nullif(q.diluted_profit,0)
        ELSE q.diluted_eps END AS diluted_eps
    FROM issuer_notes f JOIN issuer_disclosures a ON a.date=f.date AND a.period='FY'
    JOIN issuer_disclosures n ON n.date=(date_trunc('year',f.date)+interval '9 months - 1 day')::date AND n.period='YTD'
    LEFT JOIN issuer_share_facts s ON s.date=f.date
    LEFT JOIN issuer_outstanding stock ON stock.date=f.date AND stock.shares>0
    CROSS JOIN LATERAL (SELECT coalesce(CASE WHEN s.q4_basic_uses_outstanding THEN stock.shares/1000 END,
      f.q4_basic_issued_thousands) AS basic_shares,
      CASE WHEN s.q4_dilution_from_ytd THEN a.diluted_profit-n.diluted_profit ELSE f.profit END AS diluted_profit,
      a.diluted_eps-n.diluted_eps AS diluted_eps) q
    WHERE extract(month FROM f.date)=12
  ), issuer_values AS (
    SELECT date,CASE $5 WHEN 'EPS' THEN basic_eps WHEN 'DilutedEPS' THEN diluted_eps
      WHEN 'BasicShares' THEN 1000*basic_shares WHEN 'DilutedShares' THEN 1000*diluted_shares
      WHEN 'DilutedProfit' THEN 1000*diluted_profit END AS amount
    FROM (
      SELECT date,period,diluted_profit,basic_shares,diluted_shares,basic_eps,diluted_eps FROM issuer_disclosures
      UNION ALL SELECT date,'FQ',diluted_profit,basic_shares,diluted_shares,basic_eps,diluted_eps FROM issuer_fourth_quarter
    ) v WHERE $5<>'OutstandingShares' AND period=CASE WHEN $6='TTM' THEN 'FQ' ELSE $6 END
    UNION ALL
    SELECT date,shares FROM issuer_outstanding WHERE $5='OutstandingShares' AND shares>0
      AND ($6='FQ' OR ($6='FY' AND extract(month FROM date)=12))
  ), issuer_output AS (
    SELECT date,CASE WHEN $5 IN ('EPS','DilutedEPS') THEN round(amount,5) ELSE amount END AS amount
    FROM issuer_values WHERE $6<>'TTM'
    UNION ALL
    SELECT q.date,round(q.amount,5)+round(p1.amount,5)+round(p2.amount,5)+round(p3.amount,5)
    FROM issuer_values q
    JOIN issuer_values p1 ON p1.date=date_trunc('month',q.date)-interval '2 months 1 day'
    JOIN issuer_values p2 ON p2.date=date_trunc('month',q.date)-interval '5 months 1 day'
    JOIN issuer_values p3 ON p3.date=date_trunc('month',q.date)-interval '8 months 1 day'
    WHERE $6='TTM'
  ), issuer_filed_eps AS (
    SELECT date,CASE WHEN $5 NOT IN ('EPS','DilutedEPS') THEN amount
      WHEN abs(mod(amount,0.0002))=0.00005 THEN trunc(amount,4)
      ELSE round(amount,4) END AS amount,1 AS preferred FROM issuer_output WHERE amount IS NOT NULL
  )`

const pineIssuerFinancialEPS = pineIssuerEPSPeriods + `
  SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',r.amount::double precision,bar.date
  FROM issuer_filed_eps r CROSS JOIN LATERAL (
` + pineLastFiscalTradingBar + ` UNION ALL ` + pineFinancialAnchor + `
  AND $5='EPS' AND $6<>'TTM' AND NOT EXISTS (SELECT 1 FROM issuer_filed_eps f WHERE f.date=r.date)
`
