package httpapi

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"twstock/internal/analysis"
	"twstock/internal/realtime"
)

type pineMetric struct{ dataset, key string }

//go:embed pine_tsmc_filings.json
var pineTSMCFilingsJSON string

//go:embed pine_mops_financial_filings.json
var pineMOPSFinancialJSON []byte

//go:embed pine_twse_dividend_notices.json
var pineTWSEDividendNoticesJSON string

//go:embed pine_dividend_revisions.json
var pineDividendRevisionsJSON string

var pineMOPSFinancialSources = func() map[string]json.RawMessage {
	var filings map[string]json.RawMessage
	if err := json.Unmarshal(pineMOPSFinancialJSON, &filings); err != nil {
		panic(err)
	}
	return filings
}()

var pineQuarterlyMetrics = map[string]pineMetric{
	"CASH_F_OPERATING_ACTIVITIES":       {"TaiwanStockCashFlowsStatement", "CashFlowsFromOperatingActivities"},
	"CASH_F_INVESTING_ACTIVITIES":       {"TaiwanStockCashFlowsStatement", "CashProvidedByInvestingActivities"},
	"CASH_F_FINANCING_ACTIVITIES":       {"TaiwanStockCashFlowsStatement", "CashFlowsProvidedFromFinancingActivities"},
	"TOTAL_REVENUE":                     {"TaiwanStockFinancialStatements", "Revenue"},
	"COST_OF_GOODS":                     {"TaiwanStockFinancialStatements", "CostOfGoodsSold"},
	"TOTAL_OPER_EXPENSE":                {"TaiwanStockFinancialStatements", "CostOfGoodsSold"},
	"GROSS_PROFIT":                      {"TaiwanStockFinancialStatements", "GrossProfit"},
	"OPER_INCOME":                       {"TaiwanStockFinancialStatements", "OperatingIncome"},
	"PRETAX_INCOME":                     {"TaiwanStockFinancialStatements", "PreTaxIncome"},
	"NET_INCOME":                        {"TaiwanStockFinancialStatements", "EquityAttributableToOwnersOfParent"},
	"TOTAL_NON_OPER_INCOME":             {"TaiwanStockFinancialStatements", "TotalNonoperatingIncomeAndExpense"},
	"TOTAL_ASSETS":                      {"TaiwanStockBalanceSheet", "TotalAssets"},
	"TOTAL_LIABILITIES":                 {"TaiwanStockBalanceSheet", "Liabilities"},
	"TOTAL_LIABILITIES_SHRHLDRS_EQUITY": {"TaiwanStockBalanceSheet", "TotalLiabilitiesEquity"},
	"INCOME_TAX_PAYABLE":                {"TaiwanStockBalanceSheet", "CurrentTaxLiabilities"},
	"MINORITY_INTEREST":                 {"TaiwanStockBalanceSheet", "NoncontrollingInterests"},
	"EARNINGS_PER_SHARE_BASIC":          {"TaiwanStockFinancialStatements", "EPS"},
	"CASH_N_EQUIVALENTS":                {"TaiwanStockBalanceSheet", "CashAndCashEquivalents"},
	"TOTAL_CURRENT_ASSETS":              {"TaiwanStockBalanceSheet", "CurrentAssets"},
	"TOTAL_CURRENT_LIABILITIES":         {"TaiwanStockBalanceSheet", "CurrentLiabilities"},
	"TOTAL_NON_CURRENT_ASSETS":          {"TaiwanStockBalanceSheet", "NoncurrentAssets"},
	"TOTAL_NON_CURRENT_LIABILITIES":     {"TaiwanStockBalanceSheet", "NoncurrentLiabilities"},
	"TOTAL_INVENTORY":                   {"TaiwanStockBalanceSheet", "Inventories"},
	"TOTAL_EQUITY":                      {"TaiwanStockBalanceSheet", "Equity"},
	"ADDITIONAL_PAID_IN_CAPITAL":        {"TaiwanStockBalanceSheet", "CapitalSurplus"},
	"PPE_TOTAL_NET":                     {"TaiwanStockBalanceSheet", "PropertyPlantAndEquipment"},
	"RETAINED_EARNINGS":                 {"TaiwanStockBalanceSheet", "RetainedEarnings"},
	// TradingView's documented financial ID contains "ASSESTS".
	"DEFERRED_TAX_ASSESTS": {"TaiwanStockBalanceSheet", "DeferredTaxAssets"},
}

type pineEventPoint struct {
	Time                   int64    `json:"time"`
	Value                  *float64 `json:"value"`
	OpenTime               *int64   `json:"openTime,omitempty"`
	CloseTime              *int64   `json:"closeTime,omitempty"`
	AvailableAt            *int64   `json:"availableAt,omitempty"`
	HistoricalOpenTime     *int64   `json:"historicalOpenTime,omitempty"`
	HistoricalIntradayTime *int64   `json:"historicalIntradayTime,omitempty"`
}

// The cutoff on verified release evidence prevents the historical anchor from
// exposing a report or revision unavailable on the selected analysis date.
const pineFilingSources = `
	WITH filings AS (
	  SELECT f.symbol,f.period,s.amounts
	  FROM jsonb_to_recordset(`

const pineVerifyFilings = `) AS f(symbol text,market text,period date,published_at timestamptz,thousands_twd jsonb,
	    accepted_et timestamptz,balance_thousands_twd jsonb,income_thousands_twd jsonb)
	  CROSS JOIN LATERAL (VALUES
	    ('TaiwanStockFinancialStatements',f.published_at,f.thousands_twd),
	    ('TaiwanStockFinancialStatements',f.accepted_et,f.income_thousands_twd),
	    ('TaiwanStockBalanceSheet',coalesce(f.accepted_et,f.published_at),f.balance_thousands_twd)
	  ) AS s(dataset,available_at,amounts)
	  WHERE coalesce(f.market,'TWSE')=$3 AND f.symbol=$1 AND s.dataset=$4 AND s.available_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei')
	    AND s.available_at<=now()
	), verified AS (
	  SELECT r.date,r.payload,f.amounts AS filing_amounts,
	    (CASE WHEN f.symbol IS NULL THEN '{}' ELSE '{"period_months":3,"fiscal_year_end_month":12}' END)::jsonb
	      || COALESCE(p.evidence,'{}'::jsonb) AS evidence
	  FROM dataset_records r
	  LEFT JOIN research_publications p ON p.dataset=r.dataset AND p.symbol=r.symbol
	   AND p.period=r.date AND p.record_key=r.record_key AND p.revision=r.revision
	   AND p.available_at>=p.published_at AND p.source_url<>''
	   AND p.available_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Taipei') AND p.available_at<=now()
	  LEFT JOIN filings f ON f.symbol=r.symbol AND f.period=r.date
	   AND r.payload->>'stock_id'=f.symbol AND r.payload->>'date'=to_char(f.period,'YYYY-MM-DD')
	   AND r.payload->'value'=to_jsonb(1000*(f.amounts->>(r.payload->>'type'))::numeric)
	 WHERE r.symbol=$1 AND r.date<$2::date AND r.dataset=$4 AND (p.revision IS NOT NULL OR f.symbol IS NOT NULL)
	   AND r.date=(date_trunc('month',r.date)+interval '1 month - 1 day')::date
	)`

const pineFinancialPeriodColumns = `
	    CASE WHEN r.evidence->>'period_months' IN ('3','6','12') THEN (r.evidence->>'period_months')::int
	         WHEN extract(month FROM r.date) IN (3,6,9,12) AND EXISTS (
	           SELECT 1 FROM verified q WHERE q.date BETWEEN date_trunc('year',r.date)::date AND r.date
	              AND extract(month FROM q.date) IN (3,9) AND COALESCE(q.evidence->>'period_months','3')='3'
	         ) THEN 3 END AS months,
	    CASE WHEN r.evidence->>'fiscal_year_end_month' ~ '^([1-9]|1[0-2])$'
	         THEN (r.evidence->>'fiscal_year_end_month')::int END AS year_end`

const pineFinancialRows = pineFilingSources + `$7::jsonb` + pineVerifyFilings + pineStatementPeriods

const pineStatementPeriods = `, observations AS (
	  SELECT date,payload,evidence FROM verified
	  WHERE $8<>'ShareOfProfitsOfAssociates' OR payload->>'type' IS DISTINCT FROM $8
	  UNION ALL
	  SELECT date,jsonb_build_object('type',$8::text,'value',
	    (CASE WHEN $8='ShareOfProfitsOfAssociates' THEN -1000 ELSE 1000 END)*(filing_amounts->>$8)::numeric),evidence
	  FROM verified WHERE $8 IN ('RightOfUseAssets','ShareOfProfitsOfAssociates') AND payload->>'type'=$5
	    AND jsonb_typeof(filing_amounts->$8)='number'
	), reports AS (
	  SELECT r.date,r.payload->>'type' AS component,(r.payload->>'value')::numeric AS amount,` + pineFinancialPeriodColumns + `
	  FROM observations r WHERE (r.payload->>'type'=$5 OR ($8<>'' AND r.payload->>'type'=$8))
	    AND jsonb_typeof(r.payload->'value')='number'
	), components AS (
	  SELECT date,months,year_end,
	         CASE WHEN min(amount)=max(amount) THEN min(amount) END AS amount
	    FROM reports GROUP BY date,months,year_end,component
	), statements AS (
	  SELECT date,months,year_end,CASE WHEN count(amount)=count(*) THEN sum(amount) END AS amount
	    FROM components GROUP BY date,months,year_end
	    HAVING count(*)=CASE WHEN $8='' THEN 1 ELSE 2 END
	), quarters AS (
	  SELECT date,CASE WHEN count(amount)=count(*) AND min(amount)=max(amount) THEN min(amount) END AS amount
	    FROM statements WHERE months=3 GROUP BY date
	), quarter_sums AS (
	  SELECT q.date,q.amount+p1.amount AS half_amount,q.amount+p1.amount+p2.amount+p3.amount AS full_amount
	    FROM quarters q
	    LEFT JOIN quarters p1 ON p1.date=date_trunc('month',q.date)-interval '2 months 1 day'
	    LEFT JOIN quarters p2 ON p2.date=date_trunc('month',q.date)-interval '5 months 1 day'
	    LEFT JOIN quarters p3 ON p3.date=date_trunc('month',q.date)-interval '8 months 1 day'
	), periods AS (
	  SELECT s.date,CASE WHEN ($6='FY' AND s.months=12) OR ($6='FH' AND s.months=6) THEN 1 ELSE 2 END AS priority,CASE
	    WHEN $6='FQ' OR $4='TaiwanStockBalanceSheet' OR ($6='FY' AND s.months=12) OR ($6='FH' AND s.months=6)
	      THEN s.amount
	    WHEN $6='FH' THEN q.half_amount ELSE q.full_amount END AS amount
	  FROM statements s LEFT JOIN quarter_sums q USING(date)
	  WHERE ($6='FQ' AND s.months=3)
	     OR ($6='TTM' AND s.months=3 AND q.full_amount IS NOT NULL)
	     OR ($6 IN ('FH','FY') AND s.year_end IS NOT NULL
	       AND mod(extract(month FROM s.date)::int-s.year_end+12,CASE WHEN $6='FH' THEN 6 ELSE 12 END)=0
	       AND ($4='TaiwanStockBalanceSheet' OR ($6='FH' AND s.months=6) OR ($6='FY' AND s.months=12)
	         OR (s.months=3 AND $5<>'EPS' AND CASE WHEN $6='FH' THEN q.half_amount ELSE q.full_amount END IS NOT NULL)))
	)`

const pinePreferredFinancialPeriods = ` FROM (
	SELECT date,amount,priority,rank() OVER (PARTITION BY date ORDER BY priority) AS preferred FROM periods
) r`

const pineFinancialBar = `, r.amount::double precision,bar.date` + pinePreferredFinancialPeriods + ` CROSS JOIN LATERAL (
`

const pineFinancialProjection = `SELECT (bar.date + time '09:00') AT TIME ZONE 'Asia/Taipei'` + pineFinancialBar

const pineFinancialAnchor = pineFinancialProjection + `
	    SELECT date FROM prices WHERE symbol=$1 AND date>r.date AND date<=$2::date ORDER BY date LIMIT 1
	  ) bar WHERE r.preferred=1
`

const pineDisclosedHalfYearFinancialAnchor = pineFinancialAnchor + `AND r.priority=1`

// The observed financial series update at New York midnight on the last
// exchange trading day of the fiscal period.
const pineFiscalCloseFinancialAnchor = `SELECT bar.date::timestamp AT TIME ZONE 'America/New_York'` + pineFinancialBar + pineLastFiscalTradingBar

func pineTSMCObservedFinancialClock(field, period string) bool {
	switch field {
	case "COST_OF_GOODS", "TOTAL_OPER_EXPENSE", "TOTAL_REVENUE", "GROSS_PROFIT", "OPER_INCOME", "PRETAX_INCOME":
		return period == "FQ" || period == "FY" || period == "TTM"
	case "PPE_TOTAL_NET", "RETAINED_EARNINGS":
		return period == "FQ" || period == "FY"
	case "TOTAL_NON_OPER_INCOME",
		"INCOME_TAX_PAYABLE", "MINORITY_INTEREST", "TOTAL_LIABILITIES_SHRHLDRS_EQUITY",
		"ADDITIONAL_PAID_IN_CAPITAL":
		return period == "FQ"
	default:
		return false
	}
}

// pineCashDividend is a cash dividend as the Pine feed carries it, in the
// event series and in the next dividend alike: the provider's single-precision
// value written with nine significant digits (7.000001 is 7.00000095).
func pineCashDividend(v float64) float64 {
	v, _ = strconv.ParseFloat(strconv.FormatFloat(v, 'g', 9, 32), 64)
	return v
}

func pineTSMCNeedsDisclosedHalfYear(field string) bool {
	switch field {
	case "TOTAL_REVENUE", "GROSS_PROFIT", "OPER_INCOME", "PRETAX_INCOME", "NET_INCOME", "RETAINED_EARNINGS":
		return true
	default:
		return false
	}
}

// The exchange truncates some cash-only results. For the documented revisions,
// match the site's policy to the issuer announcement before rounding to the six
// decimal places observed in the Pine feed. Mixed events need separate cash components.
const pineDividendRows = `
	WITH verified AS (
		SELECT n.scheduled,n.date,n.gross
		FROM json_to_recordset($5::json) n(symbol text,scheduled date,date date,published date,gross float8)
		WHERE n.symbol=($3::text||':'||$1::text) AND n.published<=$2::date
	), revisions AS (
		SELECT n.* FROM json_to_recordset($6::json) n(symbol text,ex_date text,published text,earnings_cash numeric)
		WHERE n.symbol=($3::text||':'||$1::text) AND n.published < n.ex_date AND n.ex_date <= to_char($2::date,'YYYY-MM-DD')
	), policies AS (
		SELECT DISTINCT ON (payload->>'CashExDividendTradingDate')
		       payload->>'CashExDividendTradingDate' AS ex_date,
		       CASE WHEN date<=$2::date THEN COALESCE((payload->>'CashEarningsDistribution')::double precision,0)
		         + COALESCE((payload->>'CashStatutorySurplus')::double precision,0) END AS cash,
		       n.earnings_cash AS revised_cash
		  FROM dataset_records p LEFT JOIN revisions n ON n.ex_date=payload->>'CashExDividendTradingDate'
		   AND n.published=payload->>'AnnouncementDate' AND payload->>'stock_id'=p.symbol
		   AND payload->'CashEarningsDistribution'=to_jsonb(n.earnings_cash) AND payload->'CashStatutorySurplus'='0'::jsonb
		 WHERE p.symbol=$1 AND dataset='TaiwanStockDividend' AND (date<=$2::date OR n.earnings_cash IS NOT NULL)
		   AND payload->>'CashExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
		   AND payload->>'AnnouncementDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
		   AND payload->>'AnnouncementDate' <= payload->>'CashExDividendTradingDate'
		   AND (jsonb_typeof(payload->'CashEarningsDistribution')='number'
		        OR jsonb_typeof(payload->'CashStatutorySurplus')='number')
		   AND COALESCE(jsonb_typeof(payload->'CashEarningsDistribution'),'null') IN ('null','number')
		   AND COALESCE(jsonb_typeof(payload->'CashStatutorySurplus'),'null') IN ('null','number')
		 ORDER BY payload->>'CashExDividendTradingDate',payload->>'AnnouncementDate' DESC,
		          payload->>'AnnouncementTime' DESC NULLS LAST, revision DESC, record_key
	), recorded AS (
		SELECT r.date AS event_date,
		       CASE WHEN r.payload->>'stock_or_cache_dividend' IN ('息','除息') AND jsonb_typeof(r.payload->'stock_and_cache_dividend')='number'
		            THEN CASE WHEN to_jsonb(trunc(p.revised_cash,6))=r.payload->'stock_and_cache_dividend'
		                      THEN round(p.revised_cash,6)::double precision
		                      ELSE (r.payload->>'stock_and_cache_dividend')::double precision END
		            ELSE p.cash END AS amount
		  FROM dataset_records r LEFT JOIN policies p ON p.ex_date=r.date::text
		 WHERE r.symbol=$1 AND r.date<=$2::date AND r.dataset='TaiwanStockDividendResult'
		   AND r.payload->>'stock_or_cache_dividend' IN ('息','除息','權息','除權息')
		   AND NOT EXISTS(SELECT 1 FROM verified n WHERE r.date IN (n.scheduled,n.date))
	), supported AS (
		SELECT event_date,amount FROM recorded
		UNION ALL
		SELECT date,gross FROM verified WHERE date<=$2::date
		UNION ALL
		SELECT n.date,n.gross FROM json_to_recordset($4::json) n(symbol text,date date,gross float8)
		WHERE n.symbol=($3::text||':'||$1::text) AND n.date<=$2::date
		  AND NOT EXISTS(SELECT 1 FROM recorded r WHERE r.event_date=n.date)
		  AND NOT EXISTS(SELECT 1 FROM verified r WHERE n.date IN (r.scheduled,r.date))
	)
	SELECT (event_date+time '09:00') AT TIME ZONE 'Asia/Taipei',amount,event_date FROM supported
`

func (s *Server) pineEventSeries(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	exchange, code, ok := strings.Cut(r.PathValue("symbol"), ":")
	end := q.Get("end")
	if !analysis.ValidDate(end) {
		fail(w, 400, "請提供有效的 Pine 分析截止日期")
		return
	}
	key := pineSeriesKey{Function: q.Get("function"), Symbol: r.PathValue("symbol"), Field: q.Get("field"), Period: q.Get("period")}
	economic := key.Function == "economic"
	balanceRatio := key.Function == "financial" && pineBalanceRatioLines[key.Field] != nil
	incomeMargin := key.Function == "financial" && pineMarginNumerators[key.Field] != ""
	growth := key.Function == "financial" && pineGrowthComponent[key.Field] != ""
	bookValue := key.Function == "financial" && (key.Field == "BOOK_VALUE_PER_SHARE" || key.Field == "COMMON_EQUITY_TOTAL")
	if economic {
		key.Symbol, key.Field = strings.ToUpper(key.Symbol), strings.ToUpper(key.Field)
	}
	if status, reason := key.validate(); status != 0 {
		if (bookValue || (growth && pineGrowthComponent[key.Field] == "DilutedEPS")) && key.Period == "TTM" && pineCompanyKey.MatchString(key.Symbol) && (exchange == "TWSE" || exchange == "TWSE_DLY" || exchange == "TPEX") {
			fail(w, 404, "Symbol resolve error: FUND:"+exchange+";"+code+";"+key.Field+"_TTM")
			return
		}
		if (balanceRatio || (incomeMargin && key.Field == "OPERATING_MARGIN")) && key.Period == "TTM" &&
			pineCompanyKey.MatchString(key.Symbol) && (exchange == "TWSE" || exchange == "TWSE_DLY" || exchange == "TPEX") {
			fail(w, 404, "Symbol resolve error: FUND:"+strings.TrimSuffix(exchange, "_DLY")+";"+code+";"+key.Field+"_TTM")
			return
		}
		if economic && key.Period == "" {
			ticker := "ECONOMICS:" + key.Symbol + key.Field
			if strings.ContainsFunc(ticker, unicode.IsSpace) {
				fail(w, 404, "Symbol resolve error: "+strings.TrimRightFunc(ticker, unicode.IsSpace))
			} else {
				fail(w, 404, "Invalid symbol: "+ticker)
			}
			return
		}
		fail(w, status, reason)
		return
	}
	if key.Function == "forecast" {
		s.readPineForecast(w, r, key, end)
		return
	}
	if s.readImportedPineData(w, r, key, end) {
		return
	}
	if exchange == "TWSE_DLY" && ok {
		exchange = "TWSE"
		key.Symbol = exchange + ":" + code
		if s.readImportedPineData(w, r, key, end) {
			return
		}
	}
	args := []any{code, end, exchange}
	var dataSQL, dataset, unit string
	balanceInMillions := false
	genericOnly := r.Context().Value(pineGenericOnly{}) != nil
	if genericOnly {
		// Read the issuer as one without curated statements (see
		// pineWithGenericHistory): no curated table matches this symbol.
		key.Symbol = "GENERIC:" + code
	}
	tsmc := exchange == "TWSE" && code == "2330" && !genericOnly
	// Hon Hai and GlobalWafers also have curated filings, from 2022.
	curatedIssuer := !tsmc && (len(pineMOPSFinancialSources[key.Symbol]) > 0 || pineBalanceSheetFilings[key.Symbol] != "")
	// TSMC's balance sheet lines that its curated filings do not cover for a
	// quarter read the provider statements for that quarter.
	var historyFilings, historyLine string
	// The strict Pine request for this listed fund has an empty company-share series.
	// A registered source above takes precedence. Other unverified requests retain their diagnostics.
	fundShareSeries := key.Function == "financial" && exchange == "TWSE" && code == "0050" &&
		key.Field == "TOTAL_SHARES_OUTSTANDING" && key.Period == "FQ"
	fundBookSeries := bookValue && key.Symbol == "TWSE:0050"
	fundEPS := key.Function == "financial" && key.Symbol == "TWSE:0050" &&
		(key.Field == "EARNINGS_PER_SHARE_BASIC" || key.Field == "EARNINGS_PER_SHARE_DILUTED")
	negateExpense, genericFinancial := false, false
	switch q.Get("function") {
	case "quandl", "seed":
		fail(w, 404, "本站尚未登錄此資料集、欄序或 Pine Seeds 商品")
		return
	case "dividends":
		if q.Get("field") != "gross" && q.Get("field") != "net" {
			fail(w, 422, "本站股利資料只能對應 dividends.gross 或 dividends.net")
			return
		}
		args = append(args, pineTWSEDividendNoticesJSON, string(pineVerifiedPayoutJSON), pineDividendRevisionsJSON)
		dataSQL, dataset, unit = pineDividendRows, "TaiwanStockDividendResult 與已核對的發行人公告", "TWD/share"
	case "financial":
		// A curated issuer's diluted net income over a trailing year.
		if curatedIssuer && key.Field == "DILUTED_NET_INCOME" && key.Period == "TTM" {
			s.writePineDerivedFinancial(w, r, key, exchange, code, end,
				pineSumOf(pineTerm{pineTrailingField, "DILUTED_NET_INCOME", 1, false}))
			return
		}
		// The fields computed from other fields, for an issuer without curated
		// statements or registered publication evidence, whose fields read the
		// provider statements at the fiscal close.
		if ratio, ok := pineIssuerFieldDefinition(key.Field, key.Period); ok && !tsmc &&
			len(pineMOPSFinancialSources[key.Symbol]) == 0 && pineBalanceSheetFilings[key.Symbol] == "" {
			var stock, published bool
			if err := s.S.DB.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind='stock'),
				EXISTS(SELECT 1 FROM research_publications WHERE symbol=$1 AND dataset IN ($2,$3))`, code, pineIncome, pineBalance).Scan(&stock, &published); err != nil {
				s.dbError(w, err)
				return
			}
			if stock && !published {
				s.writePineDerivedFinancial(w, r, key, exchange, code, end, ratio)
				return
			}
		}
		if fundEPS {
			dataset, unit = "元大台灣50 ETF 公司每股盈餘", "TWD/share"
			break
		}
		if growth {
			var fields []any
			dataSQL, fields = pineFiscalGrowthData(key)
			args = append(args, fields...)
			dataset, unit = "TaiwanStockFinancialStatements 與已核對的同期財報", "percent"
			break
		}
		if fundShareSeries {
			dataset, unit = "元大台灣50 ETF 公司普通股季報股數", "shares"
			break
		}
		if bookValue {
			dataset, unit = "TaiwanStockBalanceSheet 與合併財報股本附註", "TWD/share"
			if key.Field == "COMMON_EQUITY_TOTAL" {
				unit, balanceInMillions = "TWD", true
			}
			if fundBookSeries {
				dataset = "元大台灣50 ETF 公司財報"
				break
			}
			filings, capital := pineBookValueSources(key.Symbol)
			if filings != "" && capital != "" {
				args = append(args, "TaiwanStockBalanceSheet", key.Field, key.Period, filings, capital, pineBookCapitalNotes)
				dataSQL = pineBookValueRows
			}
			break
		}
		if lines, noteLines := pineBalanceInputs(key.Symbol, key.Field, key.Period); lines != nil {
			dataset, unit = "TaiwanStockBalanceSheet", "ratio"
			if key.Field == "TOTAL_INVENTORY" {
				unit, balanceInMillions = "TWD", true
			}
			filings := pineBalanceSheetFilings[key.Symbol]
			if filings == "" {
				filings = "[]"
			}
			notes := "[]"
			if len(noteLines) > 0 {
				notes = string(pineBalanceComponentSources[key.Symbol])
			}
			args = append(args, dataset, key.Field, key.Period, filings, lines, noteLines, notes)
			dataSQL = pineBalanceRatioRows
			break
		}
		if rule, ok := pineFiledBalanceFor(key.Symbol, key.Field, key.Period); ok {
			dataset, unit = "TaiwanStockBalanceSheet", "TWD"
			args = append(args, dataset, rule.base, key.Period, string(pineBalanceComponentSources[key.Symbol]), "", rule.lines)
			dataSQL, balanceInMillions = pineFiledBalanceRows, true
			break
		}
		if tsmc && key.Field == "TOTAL_SHARES_OUTSTANDING" && (key.Period == "FQ" || key.Period == "FY" || key.Period == "FH") {
			args = append(args, "TaiwanStockBalanceSheet", "OutstandingShares", key.Period, pineTSMCFilingsJSON, "", "[]", pineTSMCCommonSharesJSON)
			dataSQL, dataset, unit = pineIssuerFinancialEPS, "TaiwanStockBalanceSheet 與台積電合併財報股本附註", "shares"
			break
		}
		if component, fieldUnit := pineTSMCFinancialField(key.Field, key.Period); tsmc && component != "" {
			const statements = "TaiwanStockFinancialStatements"
			args = append(args, statements, component, key.Period, pineTSMCFilingsJSON, "", pineTSMCFinancialEPSJSON, pineTSMCDilutedShareBasesJSON)
			dataSQL, dataset, unit = pineTSMCFinancialEPS, statements+" 與台積電每股盈餘申報", fieldUnit
			if key.Field == "NET_INCOME" && key.Period != "FH" {
				// The provider's net income matches TradingView on every
				// quarter of TSMC's daily chart from 2019 on.
				historyFilings, historyLine = pineTSMCFilingsJSON, component
			}
			break
		}
		if tsmc && key.Field == "EARNINGS_PER_SHARE_DILUTED" && key.Period == "FH" {
			dataset, unit = "TaiwanStockFinancialStatements", "TWD/share"
			args = append(args, dataset, "DilutedEPS", key.Period, pineTSMCFilingsJSON, "")
			dataSQL = pineFinancialRows + pineDisclosedHalfYearFinancialAnchor
			break
		}
		if sources := pineIssuerEPSSources[key.Symbol]; len(sources) != 0 {
			if component, fieldUnit := pineIssuerEPSField(key.Field, key.Period); component != "" {
				const statements = "TaiwanStockFinancialStatements"
				mops := pineMOPSFinancialSources[key.Symbol]
				shares := pineIssuerShareBasisSources[key.Symbol]
				args = append(args, statements, component, key.Period, string(mops), "", string(sources), string(shares))
				dataSQL, dataset, unit = pineIssuerFinancialEPS, statements+"、TaiwanStockBalanceSheet 與每股盈餘及股本附註", fieldUnit
				break
			}
		}
		if exchange == "TPEX" && code == "6488" {
			if fieldUnit := pineGlobalWafersCostUnit(key.Field, key.Period); fieldUnit != "" {
				const statements = "TaiwanStockFinancialStatements"
				mops := pineMOPSFinancialSources["TPEX:6488"]
				component := pineQuarterlyMetrics[key.Field].key
				args = append(args, statements, component, key.Period, string(mops), "", pineGlobalWafersCostsJSON, key.Field)
				dataSQL, dataset, unit = pineGlobalWafersCosts, statements+"、TaiwanStockCashFlowsStatement 與環球晶財報附註", fieldUnit
				negateExpense = key.Field == "COST_OF_GOODS"
				break
			}
		}
		if incomeMargin || (tsmc && (key.Field == "GROSS_PROFIT" || key.Field == "OPER_INCOME" || key.Field == "COST_OF_GOODS")) {
			dataset, unit = "TaiwanStockFinancialStatements", "percent"
			component := pineMarginNumerators[key.Field]
			if !incomeMargin {
				component, unit = pineQuarterlyMetrics[key.Field].key, "TWD"
				negateExpense = key.Field == "COST_OF_GOODS"
			}
			filings, expenses, earnings := "[]", "[]", "[]"
			if tsmc {
				filings = pineTSMCFilingsJSON
				switch component {
				case "GrossProfit", "OperatingIncome", "CostOfGoodsSold":
					expenses = pineTSMCIncomeExpenses
				case "EquityAttributableToOwnersOfParent":
					earnings = pineTSMCFinancialEPSJSON
				}
			} else if mops := pineMOPSFinancialSources[key.Symbol]; len(mops) > 0 {
				filings = string(mops)
				if component == "EquityAttributableToOwnersOfParent" && len(pineIssuerEPSSources[key.Symbol]) > 0 {
					earnings = string(pineIssuerEPSSources[key.Symbol])
				}
			}
			args = append(args, dataset, component, key.Period, filings, incomeMargin, expenses, earnings)
			dataSQL = pineProfitRows
			break
		}
		if key.Symbol == "TWSE:2317" && (key.Period == "FQ" || (key.Period == "FY" && key.Field == "TOTAL_LIABILITIES")) {
			if metric, fieldUnit := pineHonHaiNoteField(key.Field); fieldUnit != "" {
				mops := pineMOPSFinancialSources["TWSE:2317"]
				args = append(args, metric.dataset, metric.key, key.Period, string(mops), "", pineHonHaiNotesJSON)
				dataSQL, dataset, unit = pineHonHaiFinancialFQ, metric.dataset+" 與鴻海財報附註", fieldUnit
				break
			}
		}
		metric, supported := pineQuarterlyMetrics[q.Get("field")]
		if !supported && key.Period == "FH" && len(pineFHAccounts[[2]string{key.Symbol, key.Field}]) > 0 {
			dataset, unit = "TaiwanStockBalanceSheet", "TWD"
			break
		}
		// Other financial IDs are computed from the provider's statement lines
		// unless a filed half-year archive covers the request.
		if derived, ok := pineDerivedFinancials[key.Field]; !supported && ok && len(pineHalfYearBalanceSource(key)) == 0 {
			s.writePineDerivedFinancial(w, r, key, exchange, code, end, derived)
			return
		}
		// A generic issuer's field whose TradingView definition combines
		// provider lines; curated issuers keep their verified statements.
		if generic, ok := pineGenericFinancialDefinitions[key.Field]; ok && supported && key.Period != "FH" && !tsmc &&
			len(pineMOPSFinancialSources[key.Symbol]) == 0 && pineBalanceSheetFilings[key.Symbol] == "" {
			var stock bool
			if err := s.S.DB.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind='stock')`, code).Scan(&stock); err != nil {
				s.dbError(w, err)
				return
			}
			if stock {
				s.writePineDerivedFinancial(w, r, key, exchange, code, end, generic)
				return
			}
		}
		if !supported || (key.Period == "TTM" && (metric.dataset == "TaiwanStockBalanceSheet" || metric.key == "EPS")) ||
			(key.Period != "FQ" && key.Period != "TTM" && key.Period != "FH" && key.Period != "FY") {
			fail(w, 422, "此財報欄位或會計期間尚未對應本站資料")
			return
		}
		filings := pineTSMCFilingsJSON
		mops := pineMOPSFinancialSources[key.Symbol]
		if len(mops) > 0 && metric.dataset != "TaiwanStockCashFlowsStatement" {
			filings = string(mops)
		}
		balanceFilings := pineBalanceSheetFilings[key.Symbol]
		observedBalance := metric.dataset == "TaiwanStockBalanceSheet" && balanceFilings != ""
		if observedBalance {
			filings = balanceFilings
			balanceInMillions = key.Period != "FH" && pineDirectBalanceInMillions(key.Symbol, key.Field)
		}
		// An issuer without curated filings for this statement reads the
		// provider statements, using the clock and sign of the curated issuers.
		// Registered publication evidence keeps its own clock and durations.
		genericFinancial = !tsmc && !observedBalance && (len(mops) == 0 || metric.dataset == "TaiwanStockCashFlowsStatement")
		if genericFinancial {
			var published bool
			if err := s.S.DB.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM research_publications WHERE symbol=$1 AND dataset=$2)`,
				code, metric.dataset).Scan(&published); err != nil {
				s.dbError(w, err)
				return
			}
			genericFinancial = !published
		}
		if genericFinancial {
			filings = "[]"
		}
		args = append(args, metric.dataset, metric.key, key.Period, filings)
		// Revenue and net income also read the provider statements for the
		// quarters before TSMC's curated income filings: on MediaTek's daily
		// chart the provider's revenue and net income match on every bar. So
		// does the total of cost of revenue and operating expenses, which
		// FactSet's reclassifications between the two leave unchanged
		// (GlobalWafers' 2020 Q2 to 2021 Q4 match).
		if (tsmc || curatedIssuer) && key.Period != "FH" && (metric.dataset == "TaiwanStockBalanceSheet" ||
			key.Field == "TOTAL_REVENUE" || key.Field == "NET_INCOME" || key.Field == "TOTAL_OPER_EXPENSE") {
			historyFilings, historyLine = filings, metric.key
		}
		dataset, unit = metric.dataset, "TWD"
		if metric.dataset == "TaiwanStockCashFlowsStatement" {
			dataSQL = pineCashFlowPeriods + pineFinancialAnchor
			if tsmc && key.Period != "FH" {
				dataSQL = pineCashFlowPeriods + pineCashFlowFiscalClose
			}
			if genericFinancial {
				dataSQL = pineGenericCashFlowPeriods + pineFinancialAnchor
				if key.Period != "FH" {
					dataSQL = pineGenericCashFlowPeriods + pineCashFlowFiscalClose
				}
			}
		} else if genericFinancial {
			dataSQL = pineGenericFinancialRows + pineFinancialAnchor
			if key.Period != "FH" {
				dataSQL = pineGenericFinancialRows + pineFiscalCloseFinancialAnchor
				if key.Field == "TOTAL_NON_CURRENT_ASSETS" || key.Field == "TOTAL_NON_CURRENT_LIABILITIES" {
					// TradingView subtracts the totals in millions (MediaTek).
					dataSQL = pineGenericFinancialRows + pineNoncurrentFinancialAnchor
				}
			}
			addend := ""
			if key.Field == "TOTAL_OPER_EXPENSE" {
				addend = "OperatingExpenses"
			}
			negateExpense = key.Field == "COST_OF_GOODS" || key.Field == "TOTAL_OPER_EXPENSE"
			args = append(args, addend)
		} else {
			dataSQL = pineFinancialRows + pineFinancialAnchor
			if observedBalance && key.Period == "FH" {
				dataSQL = pineFinancialRows + pineDisclosedHalfYearFinancialAnchor
			} else if key.Symbol == "TWSE:2317" && key.Field == "TOTAL_NON_CURRENT_LIABILITIES" {
				dataSQL = pineHonHaiNoncurrentLiabilities
				args = append(args, "", pineHonHaiNotesJSON)
				break
			} else if observedBalance && (key.Field == "TOTAL_NON_CURRENT_ASSETS" ||
				key.Field == "TOTAL_NON_CURRENT_LIABILITIES") {
				dataSQL = pineFinancialRows + pineNoncurrentFinancialAnchor
			} else if observedBalance || (tsmc && pineTSMCObservedFinancialClock(key.Field, key.Period)) || (len(mops) > 0 && key.Period != "FH") {
				dataSQL = pineFinancialRows + pineFiscalCloseFinancialAnchor
			} else if key.Period == "FH" && ((tsmc && pineTSMCNeedsDisclosedHalfYear(key.Field)) ||
				(len(mops) > 0 && (key.Field == "TOTAL_REVENUE" || key.Field == "GROSS_PROFIT" || key.Field == "COST_OF_GOODS" ||
					key.Field == "OPER_INCOME" || key.Field == "NET_INCOME"))) {
				dataSQL = pineFinancialRows + pineDisclosedHalfYearFinancialAnchor
			}
			addend := ""
			if key.Field == "TOTAL_OPER_EXPENSE" {
				// FinMind's OperatingExpenses subtotal excludes the cost of revenue.
				addend = "OperatingExpenses"
			}
			if (tsmc || key.Symbol == "TPEX:6488") && key.Field == "PPE_TOTAL_NET" {
				addend = "RightOfUseAssets"
			}
			if tsmc && key.Field == "PRETAX_INCOME" && key.Period != "FH" {
				// The observed TSMC series excludes the equity-method share of profits.
				addend = "ShareOfProfitsOfAssociates"
			}
			negateExpense = (tsmc || len(mops) > 0) && (key.Field == "COST_OF_GOODS" || key.Field == "TOTAL_OPER_EXPENSE")
			args = append(args, addend)
		}
		if metric.key == "EPS" {
			unit = "TWD/share"
		}
	case "splits":
		args = append(args, string(pineSplitJSON), key.Field, pineSplitRequestDates)
		dataSQL, dataset, unit = pineSplitRows, "TWSE/TPEX 換發、配股、減資與基金分割公告", "ratio"
	case "earnings":
		if tsmc {
			switch key.Field {
			case "actual":
				// Quarters before the 6-K series read the provider's EPS, dated
				// by TSMC's results conferences as for every issuer.
				history, err := s.pineEarningsBefore(r.Context(), code, end, pineTSMCEarnings[0].Time)
				if err != nil {
					s.dbError(w, err)
					return
				}
				writePineTSMCEarnings(w, end, append(history, pineTSMCEarnings...), "台積電 6-K 盈餘新聞稿與 SEC 受理時間；之前的季度為季 EPS 與公開資訊觀測站法說會")
				return
			case "standardized":
				writePineTSMCEarnings(w, end, pineTSMCStandardizedEarnings, "台積電合併財報稀釋 EPS 附註與 SEC 受理時間")
				return
			}
		}
		if key.Field != "actual" && key.Field != "standardized" && key.Field != "estimate" {
			fail(w, 422, "本站尚無此商品與口徑的盈餘來源")
			return
		}
		// Reported quarterly EPS gives the actual earnings of every issuer.
		// The site holds no diluted EPS or analyst estimates, so those series are empty.
		dataSQL, dataset, unit = pineGenericEarningsRows, "TaiwanStockFinancialStatements 季 EPS、公開資訊觀測站法說會與法定申報期限", "TWD/share"
		if key.Field != "actual" {
			dataSQL = pineNoEarningsRows
		}
	case "economic":
		if feed, ok := pineBuiltinEconomy[key.Symbol][key.Field]; ok {
			writePineEconomicFeed(w, end, feed)
			return
		}
		// This pair is absent from ECONOMICS in the archived native checks.
		if key.Symbol == "TW" && key.Field == "NFP" {
			fail(w, 404, "Invalid symbol: ECONOMICS:TWNFP")
			return
		}
		fail(w, 422, "本站尚無對應的總經資料集")
		return
	case "currency_rate":
		s.writePineCurrencyRate(w, r, strings.ToUpper(r.PathValue("symbol")), strings.ToUpper(key.Field), end)
		return
	default:
		fail(w, 422, "本站尚未提供此 Pine 資料請求")
		return
	}
	if !ok || code == "" || (exchange != "TWSE" && exchange != "TPEX") {
		fail(w, 404, "本站找不到指定交易所與商品")
		return
	}
	var kind string
	archive := pineHalfYearBalanceSource(key)
	issuerArgs, filedIssuer := args[:3:3], ""
	if len(archive) > 0 {
		// Public financials can precede the first stored trading period.
		issuerArgs = append(issuerArgs, string(archive))
		filedIssuer = ` OR (i.kind='stock' AND EXISTS (
			SELECT 1 FROM jsonb_to_recordset($4::jsonb) f(filed_at timestamptz) WHERE ` + pineFHFilingAvailable + `))`
	}
	err := s.S.DB.QueryRow(r.Context(), `SELECT kind FROM instruments i WHERE i.symbol=$1 AND (
		EXISTS (SELECT 1 FROM market_periods mp WHERE mp.symbol=i.symbol AND mp.from_date<=$2::date AND
			CASE mp.market WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' WHEN 'emerging' THEN 'TPEX' END=$3)
		OR (NOT EXISTS(SELECT 1 FROM market_periods mp WHERE mp.symbol=i.symbol)
		    AND CASE i.market WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' WHEN 'emerging' THEN 'TPEX' END=$3)`+filedIssuer+`)`, issuerArgs...).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "本站找不到指定交易所與商品")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if fundShareSeries || fundBookSeries || fundEPS {
		if kind != "etf" {
			fail(w, 422, "此財報欄位或會計期間尚未對應本站資料")
			return
		}
		write(w, 200, map[string]any{"items": []pineEventPoint{}, "dataset": dataset, "unit": unit})
		return
	}
	if dataSQL == "" && len(archive) > 0 && kind != "stock" {
		fail(w, 422, "此商品尚未對應合併財報")
		return
	}
	if bookValue && dataSQL == "" {
		fail(w, 422, "此商品的普通股權益與期末股本尚未對應本站財報")
		return
	}
	if key.Function == "splits" {
		// TWSE started ETF splits on the first day of this official register.
		// A listed ETF with verified coverage may have an empty event series.
		covered := exchange == "TWSE" && kind == "etf" && end >= twseETFSplits.first && end <= twseETFSplits.last
		if !covered && !hasSplitNotices(key.Symbol) {
			// Empty is meaningful only for a verified action register spanning the
			// site's price history of this listing. A withdrawn issue is excluded
			// after its public cancellation becomes available.
			_, known := pineEquityActionRegister.Symbols[key.Symbol]
			if kind == "stock" && known {
				var first *string
				err = s.S.DB.QueryRow(r.Context(), `SELECT MIN(p.date)::text FROM prices p WHERE p.symbol=$1 AND p.date<=$2::date
					AND CASE p.market WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' WHEN 'emerging' THEN 'TPEX' END=$3`, args[:3]...).Scan(&first)
				if err != nil {
					s.dbError(w, err)
					return
				}
				if first != nil {
					covered = pineHistoryWithoutShareActions(key.Symbol, *first, end, pineAnalysisCutoff(end))
				}
			}
			// An issue outside the action register reads the share ratios from
			// the exchange's market-wide split, par-value and stock dividend
			// records. A registered issue with an unresolved action, and an
			// event without a whole ratio, still return a diagnostic.
			if !covered && (known || (kind != "stock" && kind != "etf")) {
				fail(w, 422, "本站尚無此商品的交易所換股比例或已登錄的拆股序列")
				return
			}
		}
		dates := []string{}
		if exchange == "TWSE" && kind == "etf" {
			dates = append(dates, twseETFSplits.dates[code]...)
		}
		registryDates, _ := json.Marshal(dates)
		actions, err := s.pineDerivedActions(r.Context(), code, end, exchange)
		if err != nil {
			s.dbError(w, err)
			return
		}
		args = append(args, string(registryDates), actions, string(pineVerifiedPayoutJSON), pineShareRegisterStart(key.Symbol))
	}
	if !balanceRatio && !incomeMargin && !growth && key.Function != "splits" && kind == "etf" && strings.ContainsAny(code[len(code)-1:], "KMSC") {
		fail(w, 422, "此 ETF 的配息幣別缺乏證據")
		return
	}
	marketHistory := `(mp.market IS NOT NULL OR NOT EXISTS(SELECT 1 FROM market_periods h WHERE h.symbol=i.symbol))`
	sourceClose := "NULL::timestamptz"
	if kind == "stock" && len(archive) > 0 {
		dataSQL, args = pineFiledHalfYearQuery(key, archive, args, q.Get("source_bars") == "1")
		dataset += " 與公開資訊觀測站歷史合併財報"
		marketHistory = "(x.filed_history OR " + marketHistory + ")"
		sourceClose = "x.source_close"
	}
	rows, err := s.S.DB.Query(r.Context(), `SELECT x.event_time,x.value,COALESCE(mp.market,i.market),`+sourceClose+` FROM (`+dataSQL+`) AS x(event_time,value,event_date)
		JOIN instruments i ON i.symbol=$1
		LEFT JOIN LATERAL (SELECT market FROM market_periods mp WHERE mp.symbol=i.symbol
			AND from_date<=x.event_date AND (to_date IS NULL OR to_date>=x.event_date)
			ORDER BY from_date DESC LIMIT 1) AS mp ON true
		WHERE x.event_time<=now()
		AND `+marketHistory+`
		AND CASE COALESCE(mp.market,i.market) WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' WHEN 'emerging' THEN 'TPEX' END=$3
		ORDER BY x.event_time`, args...)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer rows.Close()
	items := []pineEventPoint{}
	incomeInMillions := key.Function == "financial" && (tsmc || len(pineMOPSFinancialSources[key.Symbol]) > 0 || genericFinancial) &&
		(key.Field == "TOTAL_REVENUE" || key.Field == "GROSS_PROFIT" || key.Field == "COST_OF_GOODS" || key.Field == "OPER_INCOME" || key.Field == "NET_INCOME")
	for rows.Next() {
		var stamp time.Time
		var value *float64
		var market string
		var financialClose *time.Time
		if err = rows.Scan(&stamp, &value, &market, &financialClose); err != nil {
			s.dbError(w, err)
			return
		}
		if value == nil {
			if key.Function == "splits" {
				fail(w, 422, "本站已有分割事件但缺少可核對的原新股數 · "+stamp.In(realtime.Taipei).Format(time.DateOnly))
				return
			}
			if key.Function == "financial" {
				fail(w, 422, "財報同一期有互相衝突的科目金額")
				return
			}
			// An ex-rights-and-dividend day whose cash the provider does not
			// tell apart (no dividend policy for it: before 2005, or FinMind's
			// missing 2009 policies) plots na on that bar instead of failing
			// the whole history.
		}
		if value != nil && negateExpense && *value != 0 {
			*value = -*value
		}
		// TradingView's standardized statements keep a provider statement's
		// currency amounts in millions: a period's exact amount plots as the
		// double nearest it in millions, times a million (533906.327 million
		// plots as 533906327000.00006 on MediaTek's daily chart). Curated
		// issuers keep their own verified precision.
		computedInMillions := key.Field == "TOTAL_NON_CURRENT_ASSETS" || key.Field == "TOTAL_NON_CURRENT_LIABILITIES"
		if value != nil && (balanceInMillions || incomeInMillions || (key.Function == "financial" && (key.Field == "TOTAL_SHARES_OUTSTANDING" ||
			genericFinancial && unit == "TWD" && !(computedInMillions && key.Period != "FH")))) {
			// Keep the precision of the observed financial series in millions.
			millions := *value / 1_000_000
			*value = millions * 1_000_000
		}
		if value != nil && key.Function == "dividends" && !pinePayoutCashDates[key.Symbol][stamp.In(realtime.Taipei).Format(time.DateOnly)] {
			*value = pineCashDividend(*value)
		}
		point := pineEventPoint{Time: stamp.UnixMilli(), Value: value}
		if financialClose != nil {
			open, close := stamp.UnixMilli(), financialClose.UnixMilli()
			point.OpenTime, point.CloseTime = &open, &close
		}
		if value != nil && (balanceRatio || incomeMargin || growth) {
			switch {
			case math.IsNaN(*value):
				// A disclosed but undefined ratio clears the previous value.
				point.Value = nil
			case incomeMargin || growth || key.Field == "CURRENT_RATIO" || key.Field == "QUICK_RATIO":
				*value, _ = strconv.ParseFloat(strconv.FormatFloat(*value, 'g', 15, 64), 64)
			}
		}
		if key.Function == "dividends" || key.Function == "splits" {
			// The curated ex-date series is a regular-session daily bar.
			// Financial publication records have their own historical anchors.
			hours := 4*time.Hour + 30*time.Minute
			if market == "emerging" {
				hours = 6 * time.Hour
			}
			open, close := stamp.UnixMilli(), stamp.Add(hours).UnixMilli()
			point.OpenTime, point.CloseTime, point.AvailableAt = &open, &close, &open
		}
		if len(items) > 0 && items[len(items)-1].Time == point.Time {
			prior := items[len(items)-1].Value
			if (prior == nil) != (point.Value == nil) || (prior != nil && *prior != *point.Value) {
				fail(w, 422, "同日有多筆互相衝突的資料，無法核對 Pine 欄位")
				return
			}
			continue
		}
		items = append(items, point)
	}
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	if key.Function == "dividends" && kind == "stock" {
		terms, err := s.pineIssueTerms(r.Context(), code, end, exchange)
		if err != nil {
			s.dbError(w, err)
			return
		}
		items = terms.withReductionCash(items)
	}
	if key.Function == "dividends" && key.Field == "net" {
		factors, _, err := s.pineShareRestatements(r.Context(), code, end, exchange, kind)
		if err != nil {
			s.dbError(w, err)
			return
		}
		pineNetDividends(items, factors)
		dataset += " 與換股比例"
	}
	if growth && len(items) == 0 && kind != "etf" && !tsmc && (key.Period == "FH" || len(pineMOPSFinancialSources[key.Symbol]) == 0) {
		// An empty history before this company's first site statement is
		// distinct from site amounts whose filing or period is unverified.
		var hasStatements bool
		err = s.S.DB.QueryRow(r.Context(), `SELECT EXISTS (SELECT 1 FROM dataset_records WHERE symbol=$1
			AND dataset='TaiwanStockFinancialStatements' AND date<=$2::date)`, code, end).Scan(&hasStatements)
		if err != nil {
			s.dbError(w, err)
			return
		}
		if hasStatements {
			fail(w, 422, "本站缺少可核對此商品與會計期間的已發布財報")
			return
		}
	}
	if historyLine != "" {
		items = s.pineWithGenericHistory(r, items, historyFilings, historyLine, key.Period)
	}
	// TSMC's quarters without a curated value of a field computed from other
	// fields come from those fields, as for an issuer without curated statements.
	if ratio, ok := pineFieldDefinition(key.Field, key.Period); ok && (tsmc || curatedIssuer) && pineCuratedDerivedHistory[key.Field] {
		derived, err := s.pineDerivedItems(r, key, exchange, code, end, ratio)
		if err != nil {
			s.dbError(w, err)
			return
		}
		covered := map[string]bool{}
		for _, point := range items {
			covered[pineStatementPeriod(point)] = true
		}
		// Another curated issuer's filings are complete from its first one, so
		// a quarter without a curated value from then on has none.
		first := ""
		if curatedIssuer {
			first = pineFirstFiledPeriod(key.Symbol)
		}
		if perShare := pineFirstPerShareQuarter(key.Symbol, key.Field); perShare != "" {
			first = perShare
		}
		for _, point := range derived {
			if period := pineStatementPeriod(point); !covered[period] && (first == "" || period < first) {
				items = append(items, point)
			}
		}
		sort.SliceStable(items, func(i, j int) bool { return items[i].Time < items[j].Time })
	}
	if key.Function == "financial" && key.Period == "FH" && !genericOnly {
		var err error
		if items, err = s.pineWithoutQuarterlyHalves(r.Context(), code, items); err != nil {
			s.dbError(w, err)
			return
		}
	}
	write(w, 200, map[string]any{"items": items, "dataset": dataset, "unit": unit})
}

// pineHalfYearEnd is the end of the half year a FH point reports: the quarter
// end in the last week of its quarter, else the last quarter end before it (the
// next session or a publication date).
func pineHalfYearEnd(point pineEventPoint) time.Time {
	day := time.UnixMilli(point.Time).In(realtime.Taipei)
	date := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, time.UTC)
	quarter := time.Date(date.Year(), time.Month((int(date.Month())+2)/3*3)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
	if quarter.Sub(date) > 7*24*time.Hour {
		quarter = time.Date(quarter.Year(), quarter.Month()-2, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
	}
	return quarter
}

// pineWithoutQuarterlyHalves drops the FH points of the half years in which the
// issuer also reported the quarter in between. TradingView's FH series of a
// quarterly reporter is na: on TSMC's daily chart all 53 v6 FH fields are na
// from 1994 on, including the fields the site derived from its six-month and
// quarterly statements, and MediaTek's FH fields keep its last half-year
// report (2006) on every later bar.
func (s *Server) pineWithoutQuarterlyHalves(ctx context.Context, code string, items []pineEventPoint) ([]pineEventPoint, error) {
	if len(items) == 0 {
		return items, nil
	}
	middles := make([]string, len(items))
	for i, point := range items {
		end := pineHalfYearEnd(point)
		middles[i] = time.Date(end.Year(), end.Month()-2, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format(time.DateOnly)
	}
	rows, err := s.S.DB.Query(ctx, `SELECT DISTINCT date::text FROM dataset_records WHERE symbol=$1
		AND dataset IN ('TaiwanStockFinancialStatements','TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement')
		AND date=ANY($2::date[])`, code, middles)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	quarterly := map[string]bool{}
	for rows.Next() {
		var date string
		if err := rows.Scan(&date); err != nil {
			return nil, err
		}
		quarterly[date] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	kept := []pineEventPoint{}
	for i, point := range items {
		if !quarterly[middles[i]] {
			kept = append(kept, point)
		}
	}
	return kept, nil
}

// pineGenericOnly marks an internal request that reads a curated issuer
// through the provider statements, as for an issuer without curated filings.
type pineGenericOnly struct{}

// pineRecorder keeps an internal response.
type pineRecorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (r *pineRecorder) Header() http.Header         { return r.header }
func (r *pineRecorder) Write(b []byte) (int, error) { return r.body.Write(b) }
func (r *pineRecorder) WriteHeader(status int)      { r.status = status }

// pineFirstFiledPeriod is the first period of an issuer's curated filings.
func pineFirstFiledPeriod(symbol string) string {
	first := ""
	for _, filings := range []string{string(pineMOPSFinancialSources[symbol]), pineBalanceSheetFilings[symbol]} {
		var reports []struct {
			Period string `json:"period"`
		}
		if json.Unmarshal([]byte(filings), &reports) != nil {
			continue
		}
		for _, report := range reports {
			if report.Period != "" && (first == "" || report.Period < first) {
				first = report.Period
			}
		}
	}
	return first
}

// pineStatementPeriod is the fiscal quarter of a financial point: a point on
// the last trading days of a quarter belongs to that quarter, a later one (on
// a publication date) to the quarter before.
func pineStatementPeriod(point pineEventPoint) string {
	newYork, _ := time.LoadLocation("America/New_York")
	day := time.UnixMilli(point.Time).In(newYork)
	date := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, time.UTC)
	quarter := time.Date(date.Year(), time.Month((int(date.Month())+2)/3*3)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
	if quarter.Sub(date) > 15*24*time.Hour {
		quarter = time.Date(quarter.Year(), quarter.Month()-2, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
	}
	return quarter.Format(time.DateOnly)
}

// pineWithGenericHistory adds the provider statements for the quarters whose
// curated filings do not report this statement line and whose curated
// series has no point. TradingView plots
// those quarters too (TSMC daily probe from 2021), and the provider's balance
// sheets match them. A quarter the filings do report keeps the curated value,
// or none when the provider's line disagrees with the filing.
func (s *Server) pineWithGenericHistory(r *http.Request, curated []pineEventPoint, filings, line, period string) []pineEventPoint {
	// A report covers the line when any of its statements (balance sheet,
	// quarterly or year-to-date income) reports it.
	var reports []map[string]json.RawMessage
	if json.Unmarshal([]byte(filings), &reports) != nil {
		return curated
	}
	covered := map[string]bool{}
	for _, report := range reports {
		var period string
		if json.Unmarshal(report["period"], &period) != nil {
			continue
		}
		for _, statement := range report {
			var lines map[string]json.RawMessage
			if json.Unmarshal(statement, &lines) == nil && lines[line] != nil {
				covered[period] = true
			}
		}
	}
	if period == "TTM" {
		// A trailing year needs the filings of all four of its quarters: one
		// that starts before the first filing reads the provider statements
		// (Hon Hai's and GlobalWafers' 2022 Q1 to Q3).
		trailing := map[string]bool{}
		for quarter := range covered {
			end, err := time.Parse(time.DateOnly, quarter)
			if err != nil {
				continue
			}
			whole := true
			for back := 1; back <= 3; back++ {
				prior := time.Date(end.Year(), end.Month()-time.Month(3*back)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
				whole = whole && covered[prior.Format(time.DateOnly)]
			}
			trailing[quarter] = whole
		}
		covered = trailing
	}
	recorder := &pineRecorder{header: http.Header{}, status: 200}
	s.pineEventSeries(recorder, r.WithContext(context.WithValue(r.Context(), pineGenericOnly{}, true)))
	var generic struct {
		Items []pineEventPoint `json:"items"`
	}
	if recorder.status != 200 || json.Unmarshal(recorder.body.Bytes(), &generic) != nil {
		return curated
	}
	for _, point := range curated {
		covered[pineStatementPeriod(point)] = true
	}
	merged := append([]pineEventPoint{}, curated...)
	for _, point := range generic.Items {
		if !covered[pineStatementPeriod(point)] {
			merged = append(merged, point)
		}
	}
	sort.SliceStable(merged, func(i, j int) bool { return merged[i].Time < merged[j].Time })
	return merged
}
