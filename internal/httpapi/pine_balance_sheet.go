package httpapi

import (
	_ "embed"
	"encoding/json"
)

// Each supplemental report carries its own publication time. The same-period
// MOPS summary can establish a few lines earlier than the full report.
//
//go:embed pine_balance_sheet_filings.json
var pineBalanceSheetReportsJSON []byte

var pineBalanceSheetFilings = func() map[string]string {
	var supplements map[string][]json.RawMessage
	if err := json.Unmarshal(pineBalanceSheetReportsJSON, &supplements); err != nil {
		panic(err)
	}
	combined := make(map[string]string, len(supplements))
	for ticker, reports := range supplements {
		original := pineMOPSFinancialSources[ticker]
		if ticker == "TWSE:2330" {
			original = json.RawMessage(pineTSMCFilingsJSON)
		}
		var summaries []json.RawMessage
		if err := json.Unmarshal(original, &summaries); err != nil {
			panic(err)
		}
		encoded, err := json.Marshal(append(summaries, reports...))
		if err != nil {
			panic(err)
		}
		combined[ticker] = string(encoded)
	}
	return combined
}()

// The native noncurrent figures subtract totals in millions of TWD. Use the
// separately verified inputs from this fiscal date only when they reconcile
// exactly to the filed noncurrent balance. Independent revisions can disagree.
const pineNoncurrentFinancialAnchor = `SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',
	(SELECT CASE WHEN total_min=total_max AND current_min=current_max AND total_min-current_min=r.amount
	   THEN (total_min::float8 / 1000000 - current_min::float8 / 1000000) * 1000000
	   ELSE r.amount::float8 END FROM (
		SELECT min(amount) FILTER (WHERE is_total) AS total_min, max(amount) FILTER (WHERE is_total) AS total_max,
		       min(amount) FILTER (WHERE NOT is_total) AS current_min, max(amount) FILTER (WHERE NOT is_total) AS current_max
		FROM (SELECT (payload->>'value')::numeric AS amount, payload->>'type' IN ('TotalAssets','Liabilities') AS is_total
		      FROM verified WHERE date=r.date AND jsonb_typeof(payload->'value')='number'
		        AND (($5='NoncurrentAssets' AND payload->>'type' IN ('TotalAssets','CurrentAssets'))
		          OR ($5='NoncurrentLiabilities' AND payload->>'type' IN ('Liabilities','CurrentLiabilities')))) components
	) balances), bar.date` + pinePreferredFinancialPeriods + ` CROSS JOIN LATERAL (` + pineLastFiscalTradingBar

func pineDirectBalanceInMillions(ticker, field string) bool {
	switch field {
	case "TOTAL_ASSETS", "TOTAL_CURRENT_ASSETS", "TOTAL_CURRENT_LIABILITIES", "TOTAL_INVENTORY", "TOTAL_EQUITY",
		"TOTAL_LIABILITIES_SHRHLDRS_EQUITY", "MINORITY_INTEREST", "INCOME_TAX_PAYABLE", "DEFERRED_TAX_ASSESTS":
		return true
	case "CASH_N_EQUIVALENTS":
		return ticker == "TWSE:2330"
	case "TOTAL_LIABILITIES", "PPE_TOTAL_NET":
		return ticker != "TWSE:2317"
	default:
		return false
	}
}
