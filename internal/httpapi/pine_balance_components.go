package httpapi

import (
	_ "embed"
	"encoding/json"
)

//go:embed pine_balance_components.json
var pineBalanceComponentDocuments []byte

var pineBalanceComponentSources = func() map[string]json.RawMessage {
	var issuers map[string]json.RawMessage
	if err := json.Unmarshal(pineBalanceComponentDocuments, &issuers); err != nil {
		panic(err)
	}
	return issuers
}()

// The first field is the site balance that must reconcile with this filing.
// Each summand is a distinct current-period line in that same document.
type pineFiledBalance struct {
	base  string
	lines []string
}

var pineFiledBalances = map[string]map[string]pineFiledBalance{
	"TWSE:2330": {
		"CASH_N_SHORT_TERM_INVEST":   {"CashAndCashEquivalents", []string{"CashAndCashEquivalents", "CurrentFVTPL", "CurrentFVOCI", "CurrentAmortizedCost", "PledgedDeposits"}},
		"ADDITIONAL_PAID_IN_CAPITAL": {"CapitalSurplus", []string{"SharePremium", "DonatedCapital"}},
		"RETAINED_EARNINGS":          {"RetainedEarnings", []string{"UnappropriatedEarnings", "MergerSurplus", "DisposalSurplus", "SubsidiaryEquityChange", "AssociateEquityChange"}},
	},
	"TWSE:2317": {
		"CASH_N_EQUIVALENTS":         {"CashAndCashEquivalents", []string{"CashAndCashEquivalents", "CurrentRestrictedDeposits"}},
		"CASH_N_SHORT_TERM_INVEST":   {"CashAndCashEquivalents", []string{"CashAndCashEquivalents", "CurrentFVTPL", "CurrentAmortizedCost", "CurrentHedgingAssets"}},
		"ADDITIONAL_PAID_IN_CAPITAL": {"CapitalSurplus", []string{"SharePremium"}},
		"RETAINED_EARNINGS":          {"RetainedEarnings", []string{"UnappropriatedEarnings", "SubsidiaryEquityChange", "AssociateEquityChange"}},
		"PPE_TOTAL_NET":              {"PropertyPlantAndEquipment", []string{"PropertyPlantAndEquipment", "RightOfUseAssets", "EquipmentPrepayments"}},
	},
	"TPEX:6488": {
		"CASH_N_EQUIVALENTS":         {"CashAndCashEquivalents", []string{"CashAndCashEquivalents", "CurrentRestrictedDeposits"}},
		"CASH_N_SHORT_TERM_INVEST":   {"CashAndCashEquivalents", []string{"CashAndCashEquivalents", "CurrentRestrictedDeposits", "CurrentFVTPL"}},
		"ADDITIONAL_PAID_IN_CAPITAL": {"CapitalSurplus", []string{"SharePremium", "ShareExchangePremium", "DonatedCapital"}},
		"RETAINED_EARNINGS":          {"RetainedEarnings", []string{"UnappropriatedEarnings", "SubsidiaryEquityChange"}},
	},
}

func pineFiledBalanceFor(ticker, field, period string) (pineFiledBalance, bool) {
	if period != "FQ" && period != "FY" {
		return pineFiledBalance{}, false
	}
	if ticker == "TPEX:6488" && field == "TOTAL_INVENTORY" && period == "FY" {
		return pineFiledBalance{"Inventories", []string{"Inventories", "InventoryPurchasePrepayments"}}, true
	}
	rule, ok := pineFiledBalances[ticker][field]
	return rule, ok
}

// Keep a full set of components from one published filing. A missing component
// never becomes zero. Conflicting amounts remain a data diagnostic at the API.
const pineFiledBalanceRows = pineFinancialRows + `, note_totals AS (
	SELECT DISTINCT v.date,(v.payload->>'value')::numeric AS base,lines.total
	FROM verified v CROSS JOIN LATERAL (
		SELECT 1000*sum((v.filing_amounts->>key)::numeric) AS total
		FROM unnest($9::text[]) key
		HAVING count(*) FILTER (WHERE jsonb_typeof(v.filing_amounts->key)='number')=cardinality($9::text[])
	) lines WHERE v.payload->>'type'=$5 AND v.filing_amounts ? $5
	  AND coalesce(v.payload->>'currency','TWD')='TWD' AND coalesce(v.payload->>'unit','TWD')='TWD'
)
SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',n.amount::float8,bar.date` + pinePreferredFinancialPeriods + `
JOIN LATERAL (
	SELECT CASE WHEN min(total)=max(total) THEN min(total) END AS amount
	FROM note_totals WHERE date=r.date AND base=r.amount HAVING count(*)>0 OR r.amount IS NULL
) n ON true CROSS JOIN LATERAL (` + pineLastFiscalTradingBar
