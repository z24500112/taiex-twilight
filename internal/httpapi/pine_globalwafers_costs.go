package httpapi

import _ "embed"

//go:embed pine_globalwafers_costs.json
var pineGlobalWafersCostsJSON string

func pineGlobalWafersCostUnit(field, period string) string {
	switch period {
	case "FQ", "FY", "TTM":
	case "FH":
		if field != "GROSS_PROFIT" && field != "COST_OF_GOODS" {
			return ""
		}
	default:
		return ""
	}
	switch field {
	case "GROSS_PROFIT", "COST_OF_GOODS", "COST_OF_GOODS_EXCL_DEP_AMORT", "DEPRECIATION_DEPLETION", "AMORTIZATION",
		"DEP_AMORT_EXP_INCOME_S", "CASH_FLOW_DEPRECATION_N_AMORTIZATION":
		return "TWD"
	case "GROSS_MARGIN":
		return "percent"
	}
	// Research and development expenses and their share of revenue read the
	// MOPS income statements like any issuer's, from 2019 on: the same filed
	// amounts, with the ratio to 15 significant digits.
	if period == "FQ" {
		switch field {
		case "OPERATING_EXPENSES", "SELL_GEN_ADMIN_EXP_TOTAL",
			"OTHER_OPER_EXPENSE_TOTAL", "SELL_GEN_ADMIN_EXP_OTHER":
			return "TWD"
		case "COGS_TO_REVENUE":
			return "ratio"
		}
	}
	return ""
}

// Reclassify operating depreciation and amortization using the issuer's
// functional-expense notes. Filed figures are in thousands of TWD. Validate
// the corresponding site inputs before using them and honor the report's
// publication date separately from the observed historical chart anchor.
const pineGlobalWafersCosts = pineFinancialRows + `,
  gwc_notes AS (
    SELECT * FROM jsonb_to_recordset($9::jsonb) AS f(date date,available_at timestamptz,
      filed jsonb,annual_filed jsonb,research numeric,depreciation jsonb,amortization jsonb)
  ), gwc_published AS (
    SELECT * FROM gwc_notes WHERE date<$2::date AND available_at<=now()
      AND available_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei')
  ), gwc_verified AS (
    SELECT f.date,e.key,min((r.payload->>'value')::numeric) AS amount
    FROM gwc_published f
    CROSS JOIN LATERAL jsonb_each(f.filed || jsonb_build_object(
      'Depreciation',f.depreciation->'year_to_date','AmortizationExpense',f.amortization->'year_to_date'
    )) e
    JOIN dataset_records r ON r.symbol=$1 AND r.date=f.date AND r.payload->>'type'=e.key
      AND r.dataset=CASE WHEN e.key IN ('Depreciation','AmortizationExpense') THEN 'TaiwanStockCashFlowsStatement' ELSE $4 END
      AND r.payload->>'stock_id'=$1 AND r.payload->>'date'=to_char(f.date,'YYYY-MM-DD')
      AND jsonb_typeof(r.payload->'value')='number'
    GROUP BY f.date,e.key,e.value
    HAVING min((r.payload->>'value')::numeric)=1000*(e.value::numeric)
       AND max((r.payload->>'value')::numeric)=1000*(e.value::numeric)
  ), gwc_site AS (
    SELECT date,
      max(amount) FILTER (WHERE key='Revenue') AS revenue,
      max(amount) FILTER (WHERE key='GrossProfit') AS gross,
      max(amount) FILTER (WHERE key='CostOfGoodsSold') AS cost,
      max(amount) FILTER (WHERE key='OperatingExpenses') AS opex,
      max(amount) FILTER (WHERE key='OperatingIncome') AS operating_income,
      max(amount) FILTER (WHERE key='Depreciation') AS depreciation_ytd,
      max(amount) FILTER (WHERE key='AmortizationExpense') AS amortization_ytd
    FROM gwc_verified GROUP BY date
  ), gwc_quarters AS (
    SELECT f.date,s.revenue,s.gross,s.cost,s.opex,s.operating_income,
      CASE WHEN s.opex IS NOT NULL THEN 1000*f.research END AS rnd,
      1000*((f.depreciation->>'operating')::numeric+(f.amortization->>'operating')::numeric) AS operating_da,
      1000*((f.depreciation->>'quarter')::numeric+(f.amortization->>'quarter')::numeric) AS income_da,
      CASE WHEN extract(month FROM f.date)=3 THEN s.depreciation_ytd
           WHEN f.date=(SELECT min(date) FROM gwc_notes) AND s.depreciation_ytd IS NOT NULL
             THEN 1000*(f.depreciation->>'quarter')::numeric
           ELSE s.depreciation_ytd-prev.depreciation_ytd END AS cash_dep,
      CASE WHEN extract(month FROM f.date)=3 THEN s.amortization_ytd
           WHEN f.date=(SELECT min(date) FROM gwc_notes) AND s.amortization_ytd IS NOT NULL
             THEN 1000*(f.amortization->>'quarter')::numeric
           ELSE s.amortization_ytd-prev.amortization_ytd END AS cash_amort
    FROM gwc_published f JOIN gwc_site s USING (date)
    LEFT JOIN gwc_site prev ON prev.date=(date_trunc('month',f.date)-interval '2 months 1 day')::date
  ), gwc_rolling AS (
    SELECT date,
      CASE WHEN count(revenue) OVER w=4 THEN sum(revenue) OVER w END AS revenue,
      CASE WHEN count(gross) OVER w=4 THEN sum(gross) OVER w END AS gross,
      CASE WHEN count(cost) OVER w=4 THEN sum(cost) OVER w END AS cost,
      CASE WHEN count(operating_da) OVER w=4 THEN sum(operating_da) OVER w END AS operating_da,
      CASE WHEN count(income_da) OVER w=4 THEN sum(income_da) OVER w END AS income_da,
      CASE WHEN count(cash_dep) OVER w=4 THEN sum(cash_dep) OVER w END AS cash_dep,
      CASE WHEN count(cash_amort) OVER w=4 THEN sum(cash_amort) OVER w END AS cash_amort
    FROM gwc_quarters
    WINDOW w AS (ORDER BY extract(year FROM date)*4+extract(quarter FROM date) RANGE BETWEEN 3 PRECEDING AND CURRENT ROW)
  ), gwc_periods AS (
    SELECT * FROM gwc_quarters WHERE $6='FQ'
    UNION ALL
    SELECT date,revenue,gross,cost,NULL,NULL,NULL,operating_da,income_da,cash_dep,cash_amort
    FROM gwc_rolling WHERE $6='TTM'
    UNION ALL
    SELECT f.date,
      CASE WHEN r.revenue=1000*(f.annual_filed->>'Revenue')::numeric THEN r.revenue END,
      CASE WHEN r.gross=1000*(f.annual_filed->>'GrossProfit')::numeric THEN r.gross END,
      CASE WHEN r.cost=1000*(f.annual_filed->>'CostOfGoodsSold')::numeric THEN r.cost END,
      NULL,NULL,NULL,
      1000*((f.depreciation->>'operating_year_to_date')::numeric+(f.amortization->>'operating_year_to_date')::numeric),
      1000*((f.depreciation->>'year_to_date')::numeric+(f.amortization->>'year_to_date')::numeric),
      s.depreciation_ytd,s.amortization_ytd
    FROM gwc_published f JOIN gwc_rolling r USING (date) JOIN gwc_site s USING (date)
    WHERE $6='FY' AND f.annual_filed IS NOT NULL
  ), gwc_amounts AS (
    SELECT date,CASE $10::text
      WHEN 'GROSS_PROFIT' THEN gross-operating_da
      WHEN 'COST_OF_GOODS' THEN cost+operating_da
      WHEN 'COST_OF_GOODS_EXCL_DEP_AMORT' THEN income_da-cost-operating_da
      WHEN 'DEPRECIATION_DEPLETION' THEN cash_dep
      WHEN 'AMORTIZATION' THEN cash_amort
      WHEN 'DEP_AMORT_EXP_INCOME_S' THEN -income_da
      WHEN 'CASH_FLOW_DEPRECATION_N_AMORTIZATION' THEN cash_dep+cash_amort
      WHEN 'GROSS_MARGIN' THEN 100*(gross-operating_da)/nullif(revenue,0)
      WHEN 'OPERATING_EXPENSES' THEN operating_da-opex
      WHEN 'SELL_GEN_ADMIN_EXP_TOTAL' THEN operating_da-opex
      WHEN 'RESEARCH_AND_DEV' THEN -rnd
      WHEN 'OTHER_OPER_EXPENSE_TOTAL' THEN operating_income-revenue+cost+opex
      WHEN 'SELL_GEN_ADMIN_EXP_OTHER' THEN operating_da+rnd-opex
      WHEN 'COGS_TO_REVENUE' THEN (cost+operating_da)/nullif(revenue,0)
      WHEN 'RESEARCH_AND_DEVELOP_TO_REVENUE' THEN 100*rnd/nullif(revenue,0)
    END AS amount
    FROM gwc_periods
  ), gwc_output AS (
    SELECT date,amount,1 AS preferred FROM gwc_amounts WHERE amount IS NOT NULL
  )
  SELECT bar.date::timestamp AT TIME ZONE 'America/New_York',r.amount::double precision,bar.date
  FROM gwc_output r CROSS JOIN LATERAL (
` + pineLastFiscalTradingBar + `
  UNION ALL
` + pineFiscalCloseFinancialAnchor + `
  AND $10 IN ('GROSS_PROFIT','COST_OF_GOODS') AND $6<>'FH'
  AND NOT EXISTS (SELECT 1 FROM gwc_notes f WHERE f.date=r.date)
  UNION ALL
` + pineDisclosedHalfYearFinancialAnchor + `
  AND $10 IN ('GROSS_PROFIT','COST_OF_GOODS') AND $6='FH'
  AND NOT EXISTS (SELECT 1 FROM gwc_notes f WHERE f.date=r.date)
`
