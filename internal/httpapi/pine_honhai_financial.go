package httpapi

import _ "embed"

//go:embed pine_honhai_financial_notes.json
var pineHonHaiNotesJSON string

func pineHonHaiNoteField(field string) (pineMetric, string) {
	switch field {
	case "TOTAL_LIABILITIES", "PRETAX_INCOME", "TOTAL_NON_OPER_INCOME":
		return pineQuarterlyMetrics[field], "TWD"
	default:
		return pineMetric{}, ""
	}
}

// Compare the filed amount to the site's quarter and use the independently
// disclosed component only after the document is available. Quarters outside
// the note archive retain the ordinary publication-backed series.
const pineHonHaiFiledNotes = `, notes AS (
	SELECT * FROM jsonb_to_recordset($9::jsonb) AS n(period date,available_at timestamptz,
	  as_filed_thousands_twd jsonb,deferred_government_grants_thousands_twd numeric,
	  equity_method_profit_thousands_twd numeric)
)`

const pineHonHaiFinancialFQ = pineFinancialRows + pineHonHaiFiledNotes + `
	SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',
	  (r.amount - 1000*CASE WHEN $5='Liabilities' THEN n.deferred_government_grants_thousands_twd
	    ELSE n.equity_method_profit_thousands_twd END)::double precision,
	  bar.date` + pinePreferredFinancialPeriods + `
	JOIN notes n ON n.period=r.date AND r.amount=1000*(n.as_filed_thousands_twd->>$5)::numeric
	  AND n.available_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') AND n.available_at<=now()
	CROSS JOIN LATERAL (
` + pineLastFiscalTradingBar + ` UNION ALL ` + pineFinancialAnchor + `
	AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.period=r.date)
	AND EXISTS (
	  SELECT 1 FROM dataset_records d JOIN research_publications p ON p.dataset=d.dataset AND p.symbol=d.symbol
	    AND p.period=d.date AND p.record_key=d.record_key AND p.revision=d.revision
	  WHERE d.symbol=$1 AND d.dataset=$4 AND d.date=r.date AND d.payload->>'type'=$5
	    AND d.payload->'value'=to_jsonb(r.amount) AND p.source_url<>'' AND p.available_at>=p.published_at
	    AND p.available_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') AND p.available_at<=now()
	)
`

// The observed liability total excludes deferred government grants. Verify
// both filed subtotals and the note before subtracting current liabilities.
const pineHonHaiNoncurrentLiabilities = pineFinancialRows + pineHonHaiFiledNotes + `
	SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',
	  (((r.amount+c.current_amount-1000*n.deferred_government_grants_thousands_twd)::float8 / 1000000
	    - c.current_amount::float8 / 1000000) * 1000000),bar.date` + pinePreferredFinancialPeriods + `
	JOIN LATERAL (
	  SELECT min((payload->>'value')::numeric) AS current_amount FROM verified
	  WHERE date=r.date AND payload->>'type'='CurrentLiabilities' AND jsonb_typeof(payload->'value')='number'
	  HAVING min((payload->>'value')::numeric)=max((payload->>'value')::numeric)
	) c ON true
	JOIN notes n ON n.period=r.date AND 1000*(n.as_filed_thousands_twd->>'Liabilities')::numeric=r.amount+c.current_amount
	  AND n.available_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') AND n.available_at<=now()
	CROSS JOIN LATERAL (` + pineLastFiscalTradingBar
