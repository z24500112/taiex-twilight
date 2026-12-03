package httpapi

import _ "embed"

// The signed difference is total capital less the ordinary-share line, in TWD.
// Each exception comes from the same period's published capital note.
//
//go:embed pine_book_value_capital.json
var pineBookCapitalNotes string

// Book value uses the period's outstanding ordinary shares, after treasury
// shares. The independent balance and capital filings both respect the cutoff.
func pineBookValueSources(ticker string) (filings, capital string) {
	filings = pineBalanceSheetFilings[ticker]
	if ticker == "TWSE:2330" {
		return filings, pineTSMCCommonSharesJSON
	}
	return filings, string(pineIssuerShareBasisSources[ticker])
}

const pineBookValuePeriods = pineFilingSources + `$7::jsonb` + pineVerifyFilings + `,
  share_basis AS (SELECT $8::jsonb AS notes)
` + pineFiledOutstandingShares + `, balance_lines AS (
    SELECT r.date,r.payload->>'type' AS line,(r.payload->>'value')::numeric AS value,` + pineFinancialPeriodColumns + `
    FROM verified r
    WHERE r.payload->>'type' IN ('Equity','NoncontrollingInterests','EquityAttributableToOwnersOfParent')
      AND jsonb_typeof(r.payload->'value')='number'
      AND coalesce(r.payload->>'currency','TWD')='TWD' AND coalesce(r.payload->>'unit','TWD')='TWD'
  ), balances AS (
    SELECT date,months,year_end,bool_or(low<>high) AS conflicting,
      min(low) FILTER (WHERE line='Equity') AS equity,
      min(low) FILTER (WHERE line='NoncontrollingInterests') AS minority,
      min(low) FILTER (WHERE line='EquityAttributableToOwnersOfParent') AS parent
    FROM (SELECT date,months,year_end,line,min(value) AS low,max(value) AS high
          FROM balance_lines GROUP BY date,months,year_end,line) amounts
    GROUP BY date,months,year_end
  ), ordinary_capital AS (
    SELECT f.date FROM issuer_share_facts f
    JOIN dataset_records r ON r.dataset=$4 AND r.symbol=$1 AND r.date=f.date
      AND r.payload->>'stock_id'=$1 AND r.payload->>'date'=to_char(f.date,'YYYY-MM-DD')
      AND r.payload->>'type' IN ('OrdinaryShare','CapitalStock')
    LEFT JOIN jsonb_to_recordset($9::jsonb) n(symbol text,period date,published_at timestamptz,capital_difference_twd numeric)
      ON n.symbol=$1 AND n.period=f.date AND n.published_at=f.available_at
    GROUP BY f.date,f.capital_twd
    HAVING count(DISTINCT r.payload->>'type')=2 AND f.capital_twd>0
      AND bool_and((r.payload->'value'=to_jsonb(f.capital_twd + CASE
        WHEN r.payload->>'type'=f.capital_field THEN 0
        WHEN r.payload->>'type'='CapitalStock' THEN coalesce(n.capital_difference_twd,0)
        ELSE -coalesce(n.capital_difference_twd,0) END)) IS TRUE)
  ), periods AS (
    SELECT b.date, CASE WHEN b.months=12 THEN 1 ELSE 2 END AS priority,
      CASE WHEN b.conflicting OR (b.parent IS NOT NULL AND b.parent<>b.equity-b.minority) THEN NULL
           WHEN $5='COMMON_EQUITY_TOTAL' THEN coalesce(b.parent,b.equity-b.minority)
           ELSE round(coalesce(b.parent,b.equity-b.minority)/s.shares,5) END AS amount
    FROM balances b JOIN ordinary_capital c ON c.date=b.date
    LEFT JOIN issuer_outstanding s ON s.date=b.date AND s.shares>0
    WHERE (b.parent IS NOT NULL OR (b.equity IS NOT NULL AND b.minority IS NOT NULL))
      AND ($5='COMMON_EQUITY_TOTAL' OR s.shares IS NOT NULL)
      AND (($6='FQ' AND b.months=3) OR ($6='FY' AND b.months IN (3,12) AND extract(month FROM b.date)=b.year_end)
        OR ($6='FH' AND b.months=6 AND mod(extract(month FROM b.date)::int-b.year_end+12,6)=0))
  )`

const pineBookValueRows = pineBookValuePeriods + pineFiscalCloseFinancialAnchor
