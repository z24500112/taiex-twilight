package httpapi

import (
	_ "embed"
	"encoding/json"
	"strconv"
)

// Each observation uses thousands of TWD from one identified MOPS filing.
// Its fiscal period, historical chart date, and public availability are distinct.
//
//go:embed pine_half_year_balances.json
var pineHalfYearBalanceDocuments []byte

// Last TWSE sessions in the filed periods, from the monthly MI_5MINS_HIST
// reports. A particular chart may have no candle on the source date.
//
//go:embed pine_half_year_sessions.json
var pineHalfYearSourceSessions string

var pineHalfYearFilings = func() map[string]json.RawMessage {
	var issuers map[string]json.RawMessage
	if err := json.Unmarshal(pineHalfYearBalanceDocuments, &issuers); err != nil {
		panic(err)
	}
	return issuers
}()

func pineHalfYearBalanceSource(key pineSeriesKey) json.RawMessage {
	if key.Function == "financial" && key.Period == "FH" {
		switch key.Field {
		case "CURRENT_RATIO", "QUICK_RATIO", "EQUITY_TO_ASSET",
			"TOTAL_CURRENT_ASSETS", "TOTAL_CURRENT_LIABILITIES", "TOTAL_INVENTORY", "TOTAL_ASSETS", "TOTAL_EQUITY", "MINORITY_INTEREST":
			return pineHalfYearFilings[key.Symbol]
		}
		return pineFHAccounts[[2]string{key.Symbol, key.Field}]
	}
	return nil
}

const pineFHFilingAvailable = `f.filed_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') AND f.filed_at<=now()`

// Supplement individual fiscal periods. Registered series are resolved before
// this adapter. A separately documented site balance takes priority for the
// same period, including its existing missing-value and conflict diagnostics.
func pineFiledHalfYearQuery(key pineSeriesKey, docs json.RawMessage, args []any, sourceBars bool) (string, []any) {
	periods := pineFinancialRows
	preferred := " AND r.priority=1"
	barDates := "date>r.period AND date<=$2::date ORDER BY date"
	clock := "(bar.date+time '09:00') AT TIME ZONE 'Asia/Taipei'"
	if pineBalanceRatioLines[key.Field] != nil || key.Field == "COMMON_EQUITY_TOTAL" {
		periods = pineBalanceRatioPeriods
		if key.Field == "COMMON_EQUITY_TOTAL" {
			periods = pineBookValuePeriods
		}
		preferred = "" // Both CTEs require a published six-month balance for FH.
		barDates = "date<=r.period AND date>=date_trunc('month',r.period)-interval '2 months' ORDER BY date DESC"
		clock = "bar.date::timestamp AT TIME ZONE 'America/New_York'"
	} else if _, ok := pineQuarterlyMetrics[key.Field]; !ok {
		// This field has only the historical filing source. Registered user
		// series have already been resolved by the endpoint.
		periods = "WITH periods(date,amount,priority) AS (SELECT NULL::date,NULL::numeric,1 WHERE false)"
	}
	docParam := "$" + strconv.Itoa(len(args)+1)
	fieldParam := "$" + strconv.Itoa(len(args)+2)
	args = append(args, string(docs), key.Field)
	historyDate, sourceClose, sourceJoin := "r.history_date", "NULL::timestamptz", ""
	if sourceBars {
		args = append(args, pineHalfYearSourceSessions)
		sourceJoin = " LEFT JOIN jsonb_each_text($" + strconv.Itoa(len(args)) + "::jsonb) cal(period,day) ON r.history_date IS NOT NULL AND cal.period=r.period::text"
		historyDate = "coalesce(cal.day::date,r.history_date)"
		sourceClose = "(cal.day::date+1)::timestamp AT TIME ZONE 'America/New_York'"
	}
	// The published cutoff is evaluated before choosing a revision. In
	// particular, the following year's comparative cannot appear in an
	// analysis dated before its own filing. No issuer price bar is necessary
	// to read an already public statement on another stock's chart.
	query := periods + `, archived_fh AS (
		SELECT DISTINCT ON (f.period) f.period,f.history_date,
		       coalesce(f.account_amount,CASE ` + fieldParam + `::text
		         WHEN 'CURRENT_RATIO' THEN CASE WHEN f.current_liabilities>0 THEN f.current_assets::float8/f.current_liabilities ELSE 'NaN'::float8 END
		         WHEN 'QUICK_RATIO' THEN CASE WHEN f.current_liabilities>0 THEN (f.current_assets-f.inventory-f.inventory_prepayments)::float8/f.current_liabilities ELSE 'NaN'::float8 END
		         WHEN 'EQUITY_TO_ASSET' THEN CASE WHEN a.total_assets>0 THEN ((a.equity-f.minority)/1000)::float8/(a.total_assets/1000)::float8 ELSE 'NaN'::float8 END
		         ELSE (CASE ` + fieldParam + `
		           WHEN 'TOTAL_CURRENT_ASSETS' THEN f.current_assets
		           WHEN 'TOTAL_CURRENT_LIABILITIES' THEN f.current_liabilities
		           WHEN 'TOTAL_INVENTORY' THEN f.inventory+f.inventory_prepayments
		           WHEN 'TOTAL_ASSETS' THEN a.total_assets
		           WHEN 'TOTAL_EQUITY' THEN a.equity
		           WHEN 'MINORITY_INTEREST' THEN f.minority
		         END / 1000)::float8 * 1000000
		       END) AS amount
		FROM jsonb_to_recordset(` + docParam + `::jsonb) f(period date,history_date date,filed_at timestamptz,
			current_assets numeric,current_liabilities numeric,inventory numeric,inventory_prepayments numeric,
			total_assets numeric,equity numeric,minority numeric,noncurrent_tax_liability_gross numeric,noncurrent_tax_liability_net numeric,
			conversion_option_in_debt numeric,account_amount float8)
		-- In filings which present the noncurrent tax balance net, recover the
		-- offsetting assets from the gross and net liabilities in that filing.
		-- An option reported in capital surplus reduces standardized equity
		-- only for a filing whose long-term debt includes that same option.
		CROSS JOIN LATERAL (SELECT f.total_assets +
			coalesce(f.noncurrent_tax_liability_gross - f.noncurrent_tax_liability_net, 0) AS total_assets,
			f.equity - coalesce(f.conversion_option_in_debt, 0) AS equity) a
		WHERE ` + pineFHFilingAvailable + `
		ORDER BY f.period,f.filed_at DESC
	), site_fh AS (
		SELECT r.date AS period,r.amount::float8 AS amount` + pinePreferredFinancialPeriods + `
		WHERE r.preferred=1` + preferred + `
	), merged_fh AS (
		SELECT period,a.history_date,CASE WHEN s.period IS NULL THEN a.amount ELSE s.amount END AS amount
		FROM site_fh s FULL JOIN archived_fh a USING(period)
	)
	SELECT CASE WHEN r.history_date IS NOT NULL THEN ` + historyDate + `::timestamp AT TIME ZONE 'America/New_York'
	            ELSE ` + clock + ` END,r.amount,coalesce(` + historyDate + `,bar.date),r.history_date IS NOT NULL AS filed_history,
	       ` + sourceClose + ` AS source_close
	FROM merged_fh r` + sourceJoin + ` LEFT JOIN LATERAL (
		SELECT date FROM prices WHERE r.history_date IS NULL AND symbol=$1 AND ` + barDates + ` LIMIT 1
	) bar ON true WHERE r.history_date IS NOT NULL OR bar.date IS NOT NULL`
	return query, args
}
