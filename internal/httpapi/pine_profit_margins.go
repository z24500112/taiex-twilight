package httpapi

import _ "embed"

// Expenses by nature, in thousands of TWD, from the statements and acceptance
// dates in pine_tsmc_filings.json. December is the full year as filed.
//
//go:embed pine_tsmc_income_expenses.json
var pineTSMCIncomeExpenses string

var pineMarginNumerators = map[string]string{
	"GROSS_MARGIN":     "GrossProfit",
	"OPERATING_MARGIN": "OperatingIncome",
	"NET_MARGIN":       "EquityAttributableToOwnersOfParent",
}

// Validate each leg against a filing available on the analysis date. Net
// income may have a separate EPS filing. Never add quarterly percentages.
const pineProfitRows = pineFilingSources + `($7::jsonb || coalesce((
	SELECT jsonb_agg(jsonb_build_object('symbol',$1::text,'period',e.date,'accepted_et',e.accepted_at,
	  'income_thousands_twd',jsonb_build_object('EquityAttributableToOwnersOfParent',e.earnings_thousands_twd)))
	FROM jsonb_to_recordset($10::jsonb) e(date date,period text,accepted_at timestamptz,earnings_thousands_twd numeric)
	WHERE e.period='FQ'
), '[]'::jsonb))` + pineVerifyFilings + `, notes AS (
	SELECT period,months,operating_expenses,other_operating_depreciation AS other_dep,
		operating_depreciation+other_operating_depreciation+operating_amortization AS nonproduction_da
	FROM jsonb_to_recordset($9::jsonb) n(period date,months int,operating_expenses numeric,
		operating_depreciation numeric,other_operating_depreciation numeric,operating_amortization numeric)
), quarter_notes AS (
	SELECT period,operating_expenses,other_dep,nonproduction_da FROM notes WHERE months=3
	UNION ALL
	SELECT n.period,CASE WHEN count(q.operating_expenses)=3 THEN n.operating_expenses-sum(q.operating_expenses) END,
		n.other_dep-sum(q.other_dep),n.nonproduction_da-sum(q.nonproduction_da)
	FROM notes n JOIN notes q ON q.months=3 AND q.period>=date_trunc('year',n.period) AND q.period<n.period
	WHERE n.months=12 GROUP BY n.period,n.operating_expenses,n.other_dep,n.nonproduction_da HAVING count(*)=3
), disclosed AS (
	SELECT * FROM verified
	UNION ALL
	SELECT r.date,r.payload,v.filing_amounts,v.evidence FROM verified v JOIN quarter_notes n ON n.period=v.date
	JOIN dataset_records r ON r.dataset=$4 AND r.symbol=$1 AND r.date=v.date AND r.payload->>'type'='OperatingExpenses'
	  AND r.payload->'value'=to_jsonb(1000*n.operating_expenses)
	WHERE v.payload->>'type'='GrossProfit' AND v.filing_amounts ? 'GrossProfit'
	UNION ALL
	-- Older filings list sales and gross profit. Corroborate the site's
	-- cost row against their difference before applying the expense note.
	SELECT r.date,r.payload,v.filing_amounts,v.evidence FROM verified v JOIN quarter_notes n ON n.period=v.date
	JOIN dataset_records r ON r.dataset=$4 AND r.symbol=$1 AND r.date=v.date AND r.payload->>'type'='CostOfGoodsSold'
	  AND r.payload->'value'=to_jsonb(1000*((v.filing_amounts->>'Revenue')::numeric-(v.filing_amounts->>'GrossProfit')::numeric))
	WHERE $5='CostOfGoodsSold' AND v.payload->>'type'='GrossProfit' AND NOT (v.filing_amounts ? 'CostOfGoodsSold')
), facts AS (
	SELECT r.date,r.payload->>'type' AS component,(r.payload->>'value')::numeric AS amount,
		r.filing_amounts ? 'GrossProfit' AS filed_income,` + pineFinancialPeriodColumns + `
	FROM disclosed r WHERE r.payload->>'stock_id'=$1 AND r.payload->>'date'=to_char(r.date,'YYYY-MM-DD')
		AND jsonb_typeof(r.payload->'value')='number'
		AND (r.payload->>'type' IN ($5,'Revenue') OR
		  ($9::jsonb<>'[]'::jsonb AND r.payload->>'type' IN ('OperatingExpenses','GrossProfit')))
), lines AS (
	SELECT date,months,year_end,component,bool_or(filed_income) AS filed_income,
		CASE WHEN min(amount)=max(amount) THEN min(amount) END AS amount
	FROM facts GROUP BY date,months,year_end,component
), paired AS (
	SELECT date,months,year_end,
		max(amount) FILTER (WHERE component=$5) AS reported,
		max(amount) FILTER (WHERE component='Revenue') AS revenue,
		max(amount) FILTER (WHERE component='GrossProfit' AND filed_income) AS gross,
		max(amount) FILTER (WHERE component='OperatingExpenses' AND filed_income) AS expenses,
		bool_or(filed_income) FILTER (WHERE component='CostOfGoodsSold') AS filed_cost,
		bool_or(amount IS NULL) AS conflicting
	FROM lines GROUP BY date,months,year_end
	HAVING bool_or(component=$5) AND (NOT $8::boolean OR bool_or(component='Revenue'))
), statements AS (
	SELECT p.date,p.months,p.year_end,p.revenue,p.conflicting,
		CASE WHEN $5='CostOfGoodsSold' AND n.period IS NOT NULL THEN
			CASE WHEN p.filed_cost THEN p.reported+1000*n.nonproduction_da END
		     WHEN n.period IS NOT NULL AND p.gross IS NOT NULL AND p.expenses IS NOT NULL THEN
			CASE $5 WHEN 'GrossProfit' THEN p.gross-1000*n.nonproduction_da
			        WHEN 'OperatingIncome' THEN p.gross-p.expenses-1000*n.other_dep END
		     WHEN $8 AND $9::jsonb<>'[]'::jsonb AND p.months=3 THEN NULL
		     ELSE p.reported END AS profit
	FROM paired p LEFT JOIN quarter_notes n ON n.period=p.date AND p.months=3
), quarters AS (
	SELECT date,max(year_end) AS year_end,min(profit) AS profit,min(revenue) AS revenue,
		bool_or(conflicting) OR coalesce(min(profit)<>max(profit),false) OR coalesce(min(revenue)<>max(revenue),false) AS conflicting
	FROM statements WHERE months=3 GROUP BY date
), rolling AS (
	SELECT q.date,q.year_end,q.profit+p1.profit+p2.profit+p3.profit AS profit,
		q.revenue+p1.revenue+p2.revenue+p3.revenue AS revenue,
		p3.profit AS first_profit,p2.profit AS second_profit,p1.profit AS third_profit,
		q.conflicting OR p1.conflicting OR p2.conflicting OR p3.conflicting AS conflicting
	FROM quarters q
	JOIN quarters p1 ON p1.date=date_trunc('month',q.date)-interval '2 months 1 day'
	JOIN quarters p2 ON p2.date=date_trunc('month',q.date)-interval '5 months 1 day'
	JOIN quarters p3 ON p3.date=date_trunc('month',q.date)-interval '8 months 1 day'
), annual_profit AS (
	SELECT (f->>'date')::date AS date,
		coalesce((f->>'earnings_thousands_twd')::numeric,(f->'annual'->>'basic_profit')::numeric) AS thousands
	FROM jsonb_array_elements($10::jsonb) f
	WHERE (f->>'period'='FY' OR jsonb_typeof(f->'annual')='object')
	  AND coalesce(f->>'accepted_at',f->>'available_at')::timestamptz<=now()
	  AND coalesce(f->>'accepted_at',f->>'available_at')::timestamptz<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei')
), fourth_profit AS (
	-- The quarterly ratio retains the rounding of subtracting each disclosed
	-- quarter in millions from the annual earnings figure, in fiscal order.
	SELECT r.date,(a.thousands/1000)::float8-(r.first_profit/1000000)::float8
		-(r.second_profit/1000000)::float8-(r.third_profit/1000000)::float8 AS millions
	FROM rolling r JOIN annual_profit a ON a.date=r.date AND 1000*a.thousands=r.profit
	WHERE $5='EquityAttributableToOwnersOfParent' AND $6='FQ' AND NOT r.conflicting
		AND extract(month FROM r.date)=r.year_end
), selected AS (
	SELECT date,1 AS priority,profit,revenue,conflicting FROM statements
	WHERE ($6='FQ' AND months=3) OR ($6='FH' AND months=6 AND mod(extract(month FROM date)::int-year_end+12,6)=0)
		OR ($6='FY' AND months=12 AND extract(month FROM date)=year_end)
	UNION ALL
	SELECT date,2,profit,revenue,conflicting FROM rolling
	WHERE $6='TTM' OR ($6='FY' AND extract(month FROM date)=year_end)
), periods AS (
	SELECT date,priority,CASE WHEN conflicting THEN NULL
		WHEN NOT $8 THEN profit::float8
		WHEN revenue=0 THEN 'NaN'::float8
		WHEN $5='GrossProfit' AND $9::jsonb<>'[]'::jsonb THEN
		  ((revenue/1000000)::float8-((revenue-profit)/1000000)::float8)/(revenue/1000000)::float8*100
		ELSE coalesce(q.millions,(profit/1000000)::float8)/(revenue/1000000)::float8*100 END AS amount
	FROM selected LEFT JOIN fourth_profit q USING(date)
	WHERE conflicting OR (profit IS NOT NULL AND (NOT $8 OR revenue IS NOT NULL))
)` + pineFiscalCloseFinancialAnchor
