package httpapi

import _ "embed"

// Revenue from the consolidated income statements, in thousands of TWD.
// December statements present a full year alongside the earlier nine months.
//
//go:embed pine_tsmc_growth_revenue.json
var pineTSMCGrowthRevenue string

var pineGrowthComponent = map[string]string{
	"REVENUE_ONE_YEAR_GROWTH":                    "Revenue",
	"EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH":   "EPS",
	"EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH": "DilutedEPS",
}

// Both observations must belong to the same fiscal period, one year apart.
// Match on the fiscal month end before moving either point to a trading day.
// SQL NULL preserves conflicting disclosures. An absent comparator withholds
// a value. A loss-to-profit transition emits no observation, allowing the
// native gaps_off merge to retain the last defined growth.
const pineYearOverYear = `, bases AS (
	SELECT date,CASE WHEN count(amount)=count(*) AND min(amount)=max(amount) THEN min(amount) END AS amount
	FROM growth_inputs GROUP BY date
), growth AS (
	SELECT c.date,1 AS preferred,CASE
		WHEN c.amount IS NULL OR (p.date IS NOT NULL AND p.amount IS NULL) THEN NULL
		WHEN p.date IS NULL THEN 'NaN'::float8
		WHEN $5='Revenue' THEN ((c.amount-p.amount)/p.amount*100)::float8
		ELSE (c.amount::float8-p.amount::float8)/abs(p.amount::float8)*100 END AS amount
	FROM bases c LEFT JOIN bases p ON p.date=(date_trunc('month',c.date)-interval '11 months 1 day')::date
	WHERE p.amount IS NULL OR c.amount IS NULL OR
		(p.amount<>0 AND ($5='Revenue' OR p.amount>=0 OR c.amount<=0))
)
SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',r.amount,bar.date
FROM growth r CROSS JOIN LATERAL (` + pineLastFiscalTradingBar

// Reuse the statements and share notes used by the corresponding financial
// series. The cutoff on each filing applies to both years independently.
func pineFiscalGrowthData(key pineSeriesKey) (string, []any) {
	const statements = "TaiwanStockFinancialStatements"
	component := pineGrowthComponent[key.Field]
	tsmc := key.Symbol == "TWSE:2330"
	filings := "[]"
	if tsmc {
		filings = pineTSMCFilingsJSON
	} else if mops := pineMOPSFinancialSources[key.Symbol]; len(mops) > 0 {
		filings = string(mops)
	}
	args := []any{statements, component, key.Period, filings, ""}
	if component != "Revenue" && key.Period != "FH" {
		if tsmc {
			return pineTSMCEPSPeriods + `, growth_inputs AS (SELECT date,amount FROM selected_eps)` + pineYearOverYear,
				append(args, pineTSMCFinancialEPSJSON, pineTSMCDilutedShareBasesJSON)
		}
		if notes := pineIssuerEPSSources[key.Symbol]; len(notes) > 0 {
			return pineIssuerEPSPeriods + `, growth_inputs AS (SELECT date,amount FROM issuer_filed_eps)` + pineYearOverYear,
				append(args, string(notes), string(pineIssuerShareBasisSources[key.Symbol]))
		}
	}
	periods := pineFinancialRows
	if tsmc && component == "Revenue" {
		// A comparison still requires the site's own amount and a matching
		// 6-K accepted by the cutoff. The supplement only verifies that row.
		periods = pineFilingSources + `($7::jsonb || (SELECT jsonb_agg(f || jsonb_build_object(
			'income_thousands_twd',jsonb_build_object('Revenue',n.revenue-coalesce(n.nine_months,0))))
			FROM jsonb_array_elements($7::jsonb) f JOIN jsonb_to_recordset($9::jsonb)
			n(period text,revenue numeric,nine_months numeric) ON f->>'period'=n.period))` + pineVerifyFilings + pineStatementPeriods
		args = append(args, pineTSMCGrowthRevenue)
	}
	return periods + `, growth_inputs AS (
		SELECT r.date,r.amount` + pinePreferredFinancialPeriods + `
		WHERE r.preferred=1 AND (r.priority=1 OR ($6<>'FH' AND ($6<>'FY' OR $5='Revenue')))
	)` + pineYearOverYear, args
}
