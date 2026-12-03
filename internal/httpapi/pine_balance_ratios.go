package httpapi

var pineBalanceRatioLines = map[string][]string{
	"CURRENT_RATIO":   {"CurrentAssets", "CurrentLiabilities"},
	"QUICK_RATIO":     {"CurrentAssets", "CurrentLiabilities", "Inventories"},
	"EQUITY_TO_ASSET": {"Equity", "NoncontrollingInterests", "TotalAssets"},
}

// A fiscal year-end balance belongs to both FQ and FY. Use the same filed
// inventory definition for the reported amount and the quick ratio.
func pineBalanceInputs(ticker, field, period string) (lines, yearEndInventory []string) {
	lines = pineBalanceRatioLines[field]
	if (period != "FQ" && period != "FY") || (field != "TOTAL_INVENTORY" && field != "QUICK_RATIO") {
		return lines, nil
	}
	inventory, ok := pineFiledBalanceFor(ticker, "TOTAL_INVENTORY", "FY")
	if !ok {
		return lines, nil
	}
	if field == "TOTAL_INVENTORY" {
		lines = []string{inventory.base}
	}
	return lines, inventory.lines
}

// Only divide balances for the same reporting date, currency and fiscal period.
const pineBalanceRatioPeriods = pineFilingSources + `($7::jsonb || $10::jsonb)` + pineVerifyFilings + `, source_rows AS (
	SELECT r.date,r.payload->>'type' AS component,(r.payload->>'value')::numeric AS raw_amount,r.filing_amounts,` + pineFinancialPeriodColumns + `
	FROM verified r
	WHERE r.payload->>'type'=ANY($8::text[]) AND jsonb_typeof(r.payload->'value')='number'
	  AND coalesce(r.payload->>'currency','TWD')='TWD' AND coalesce(r.payload->>'unit','TWD')='TWD'
), reports AS (
	SELECT r.date,r.months,r.year_end,r.component,CASE WHEN use_note THEN note.total ELSE r.raw_amount END AS amount
	FROM source_rows r CROSS JOIN LATERAL (
		SELECT r.component='Inventories' AND cardinality($9::text[])>0 AND extract(month FROM r.date)::int=r.year_end AS use_note
	) definition LEFT JOIN LATERAL (
		SELECT 1000*sum((r.filing_amounts->>line)::numeric) AS total
		FROM unnest($9::text[]) line
		HAVING count(*) FILTER (WHERE jsonb_typeof(r.filing_amounts->line)='number')=cardinality($9::text[])
	) note ON use_note
	WHERE use_note IS NOT TRUE OR note.total IS NOT NULL
), components AS (
	SELECT date,months,year_end,component, CASE WHEN min(amount)=max(amount) THEN min(amount) END AS amount
	FROM reports GROUP BY date,months,year_end,component
), statements AS (
	SELECT date,months,year_end,count(amount)<>count(*) AS conflicting,
		max(amount) FILTER (WHERE component='CurrentAssets') AS current_assets,
		max(amount) FILTER (WHERE component='CurrentLiabilities') AS current_liabilities,
		max(amount) FILTER (WHERE component='Inventories') AS inventories,
		max(amount) FILTER (WHERE component='Equity') AS equity,
		max(amount) FILTER (WHERE component='NoncontrollingInterests') AS minority,
		max(amount) FILTER (WHERE component='TotalAssets') AS assets
	FROM components GROUP BY date,months,year_end HAVING count(*)=cardinality($8::text[])
), periods AS (
	SELECT date, CASE WHEN months=12 THEN 1 ELSE 2 END AS priority,
		CASE WHEN conflicting THEN NULL
		     WHEN $5='TOTAL_INVENTORY' THEN inventories::float8
		     WHEN $5='EQUITY_TO_ASSET' AND assets>0
		       THEN ((equity-minority)/1000000)::float8 / (assets/1000000)::float8
		     WHEN $5='CURRENT_RATIO' AND current_liabilities>0 THEN current_assets::float8/current_liabilities::float8
		     WHEN $5='QUICK_RATIO' AND current_liabilities>0 AND NOT EXISTS (
		       SELECT 1 FROM instruments WHERE symbol=$1 AND industry IN ('銀行','銀行業')
		     ) THEN (current_assets-inventories)::float8/current_liabilities::float8
		     ELSE 'NaN'::float8 END AS amount
	FROM statements
	WHERE ($6='FQ' AND months=3)
	   OR ($6='FH' AND months=6 AND mod(extract(month FROM date)::int-year_end+12,6)=0)
	   OR ($6='FY' AND months IN (3,12) AND extract(month FROM date)=year_end)
)`

const pineBalanceRatioRows = pineBalanceRatioPeriods + pineFiscalCloseFinancialAnchor
