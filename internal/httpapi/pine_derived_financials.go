package httpapi

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"twstock/internal/realtime"
)

const (
	pineIncome  = "TaiwanStockFinancialStatements"
	pineBalance = "TaiwanStockBalanceSheet"
	pineCash    = "TaiwanStockCashFlowsStatement"
	// pineField terms read the site's own series for a supported Pine
	// financial ID, the same values a script requesting it receives.
	pineField = "pine-field"
	// pineIssuedShares terms read the exchange's daily count of issued shares.
	pineIssuedShares = "TaiwanStockShareholding"
	// pineTrailingField terms sum four consecutive quarters of the site's
	// quarterly series for a Pine financial ID.
	pineTrailingField = "pine-field-ttm"
	// pineMOPSIncome terms read an account of the comprehensive income
	// statements imported from MOPS (jobs.MOPSIncomeDataset) by its code.
	pineMOPSIncome = "MOPSIncomeStatement"
	// pineMOPSFunction terms read the report notes of expenses by function
	// (jobs.MOPSFunctionDataset); the key is "<nature>:<cost|expense|value>".
	pineMOPSFunction = "MOPSFunctionExpense"
	// pineMOPSPreferred terms read the preference share capital of the same
	// statements (jobs.MOPSPreferredDataset), which most companies lack.
	pineMOPSPreferred = "MOPSPreferredCapital"
)

// The depreciation and amortization charged to operating expenses, which
// FactSet moves into the cost of goods sold. Absent in a quarter without a
// readable note, where the provider's lines stand alone.
var pineOperatingDA = []pineTerm{{pineMOPSFunction, "depreciation:expense", 1, true}, {pineMOPSFunction, "amortization:expense", 1, true}}

func pineNegatedTerms(terms []pineTerm) []pineTerm {
	out := make([]pineTerm, len(terms))
	for i, term := range terms {
		term.sign = -term.sign
		out[i] = term
	}
	return out
}

// pineRounding is how TradingView stores a derived ratio.
type pineRounding int

const (
	pineSignificant15 pineRounding = iota // 15 significant digits
	pineMillionsRatio                     // the ratio of the amounts in millions, unrounded
	pineFixed5                            // 5 decimal places
)

// pineTerm is one provider line of a derived financial: its statement, its
// type, the sign it enters with, and whether an absent line counts as zero.
type pineTerm struct {
	dataset, key string
	sign         float64
	optional     bool
}

// pineDerivedFinancial computes a financial ID from provider lines: the sum of
// the numerator terms, divided by the sum of the denominator terms when there
// are any, times the scale. These definitions come from the provider's line
// items, not from TradingView's standardized statements, and await native
// comparison.
type pineDerivedFinancial struct {
	numerator, denominator []pineTerm
	scale                  float64
	unit                   string
	rounding               pineRounding
}

func pineLine(dataset, key string) pineTerm         { return pineTerm{dataset, key, 1, false} }
func pineOptionalLine(dataset, key string) pineTerm { return pineTerm{dataset, key, 1, true} }
func pineNegatedLine(dataset, key string) pineTerm  { return pineTerm{dataset, key, -1, false} }
func pineNegatedOptionalLine(dataset, key string) pineTerm {
	return pineTerm{dataset, key, -1, true}
}

var (
	pineShortTermDebt = []pineTerm{pineOptionalLine(pineBalance, "ShorttermBorrowings"),
		pineOptionalLine(pineBalance, "LongtermLiabilitiesCurrentPortion")}
	pineLongTermDebt = []pineTerm{pineOptionalLine(pineBalance, "LongtermBorrowings"),
		pineOptionalLine(pineBalance, "BondsPayable")}
	pineTotalDebt = append(append([]pineTerm{}, pineShortTermDebt...), pineLongTermDebt...)
	pineEBIT      = []pineTerm{pineLine(pineIncome, "PreTaxIncome"), pineOptionalLine(pineCash, "InterestExpense")}
	pineEBITDA    = append(append([]pineTerm{}, pineEBIT...),
		pineOptionalLine(pineCash, "Depreciation"), pineOptionalLine(pineCash, "AmortizationExpense"))
	pineFreeCashFlow = []pineTerm{pineLine(pineCash, "CashFlowsFromOperatingActivities"),
		pineOptionalLine(pineCash, "PropertyAndPlantAndEquipment")}
)

func pineFieldOf(field string) pineTerm        { return pineTerm{pineField, field, 1, false} }
func pineNegatedFieldOf(field string) pineTerm { return pineTerm{pineField, field, -1, false} }

func pineSumOf(terms ...pineTerm) pineDerivedFinancial {
	return pineDerivedFinancial{numerator: terms, scale: 1, unit: "TWD"}
}

func pineRatioOf(numerator, denominator []pineTerm, scale float64, unit string) pineDerivedFinancial {
	return pineDerivedFinancial{numerator: numerator, denominator: denominator, scale: scale, unit: unit}
}

// pineGenericFinancialDefinitions are supported financial IDs whose
// TradingView definition combines provider lines for an issuer without curated
// statements. Each held on every quarter of TSMC's and MediaTek's native daily
// output (tmp/infer/infer.mjs): net PPE includes right-of-use assets, which a
// lessee-free issuer does not report.
var pineGenericFinancialDefinitions = map[string]pineDerivedFinancial{
	"PPE_TOTAL_NET": pineSumOf(pineLine(pineBalance, "PropertyPlantAndEquipment"), pineOptionalLine(pineBalance, "RightOfUseAsset")),
	// The cost of goods takes the depreciation and amortization charged to
	// operating expenses, and gross profit gives them up: MediaTek's native
	// cost of goods is its MOPS operating costs plus these amounts less its
	// investment property depreciation on every quarter from 2020, Chunghwa
	// Telecom's (2024 Q2) the costs plus these amounts.
	"COST_OF_GOODS": pineSumOf(append([]pineTerm{pineNegatedLine(pineIncome, "CostOfGoodsSold")}, pineNegatedTerms(pineOperatingDA)...)...),
	"GROSS_PROFIT":  pineSumOf(append([]pineTerm{pineLine(pineIncome, "GrossProfit")}, pineNegatedTerms(pineOperatingDA)...)...),
}

// pineGenericFieldDefinitions are the financial IDs that TradingView computes
// from its other fields, for an issuer without curated statements and for
// TSMC's quarters without curated values. On TSMC's and MediaTek's daily
// charts, diluted net income is net income on every period, and each ratio or
// margin is the ratio of the native operands (percent for margins) rounded to
// 15 significant digits: the current ratio on all 104 FQ and FY periods, the
// margins and the quick ratio on about 97%, the rest one unit off in the 15th
// digit.
var pineGenericFieldDefinitions = map[string]pineDerivedFinancial{
	"CURRENT_RATIO": pineRatioOf([]pineTerm{pineFieldOf("TOTAL_CURRENT_ASSETS")},
		[]pineTerm{pineFieldOf("TOTAL_CURRENT_LIABILITIES")}, 1, "ratio"),
	"QUICK_RATIO": pineRatioOf([]pineTerm{pineFieldOf("TOTAL_CURRENT_ASSETS"), pineNegatedFieldOf("TOTAL_INVENTORY")},
		[]pineTerm{pineFieldOf("TOTAL_CURRENT_LIABILITIES")}, 1, "ratio"),
	"GROSS_MARGIN":       pineRatioOf([]pineTerm{pineFieldOf("GROSS_PROFIT")}, []pineTerm{pineFieldOf("TOTAL_REVENUE")}, 100, "percent"),
	"OPERATING_MARGIN":   pineRatioOf([]pineTerm{pineFieldOf("OPER_INCOME")}, []pineTerm{pineFieldOf("TOTAL_REVENUE")}, 100, "percent"),
	"NET_MARGIN":         pineRatioOf([]pineTerm{pineFieldOf("NET_INCOME")}, []pineTerm{pineFieldOf("TOTAL_REVENUE")}, 100, "percent"),
	"DILUTED_NET_INCOME": pineSumOf(pineFieldOf("NET_INCOME")),
	// Common equity is the equity of the parent's owners less the preference
	// share capital, and the ratio of equity to total assets divides the two
	// amounts in millions with the preference shares in: both hold on all 32
	// quarters of TSMC and MediaTek from 2018 to 2026, and the first on those
	// of 1101, 2002, 2881, 2882, 2887, 8112 and 9941 from 2021 Q4 to 2026 Q3,
	// but for 2025 Q3 of the three financial companies, which TradingView has
	// as restated for IFRS 17 a year later.
	"COMMON_EQUITY_TOTAL": pineSumOf(append(slices.Clip(pineParentEquity), pineTerm{pineMOPSPreferred, "", -1, true})...),
	"EQUITY_TO_ASSET": {numerator: pineParentEquity, denominator: []pineTerm{pineLine(pineBalance, "TotalAssets")},
		scale: 1, unit: "ratio", rounding: pineMillionsRatio},
	// Shares outstanding and basic earnings per share are restated for the
	// share actions after the period (pine_share_restatement.go). The
	// exchange's counts of issued shares start in December 2019.
	"TOTAL_SHARES_OUTSTANDING": {numerator: []pineTerm{{pineOutstandingShares, "", 1, false}}, scale: 1, unit: "shares"},
	"EARNINGS_PER_SHARE_BASIC": {numerator: []pineTerm{{pineEarningsShare, "", 1, false}}, scale: 1, unit: "TWD/share"},
	// Book value per share is common equity per outstanding share to 5 decimal
	// places, on all 32 quarters of both issuers.
	"BOOK_VALUE_PER_SHARE": {numerator: []pineTerm{pineFieldOf("COMMON_EQUITY_TOTAL")},
		denominator: []pineTerm{pineFieldOf("TOTAL_SHARES_OUTSTANDING")}, scale: 1, unit: "TWD/share", rounding: pineFixed5},
}

var (
	pineParentEquity = []pineTerm{pineLine(pineBalance, "Equity"),
		pineNegatedOptionalLine(pineBalance, "NoncontrollingInterests")}
	pineIssued        = pineTerm{pineIssuedShares, "NumberOfSharesIssued", 1, false}
	pineEquityPeriods = pineLine(pineBalance, "Equity")
)

// pineCuratedDerivedHistory are the fields computed from other fields that
// also fill a curated issuer's quarters without a curated value.
var pineCuratedDerivedHistory = map[string]bool{"CURRENT_RATIO": true, "QUICK_RATIO": true, "GROSS_MARGIN": true,
	"OPERATING_MARGIN": true, "NET_MARGIN": true, "DILUTED_NET_INCOME": true, "COMMON_EQUITY_TOTAL": true, "EQUITY_TO_ASSET": true,
	"TOTAL_SHARES_OUTSTANDING": true, "BOOK_VALUE_PER_SHARE": true, "EARNINGS_PER_SHARE_BASIC": true}

var pineDerivedFinancials = map[string]pineDerivedFinancial{
	// Balance sheet lines and sums.
	"ACCOUNTS_RECEIVABLES_NET": pineSumOf(pineOptionalLine(pineBalance, "AccountsReceivableNet"),
		pineOptionalLine(pineBalance, "AccountsReceivableDuefromRelatedPartiesNet")),
	"TOTAL_RECEIVABLES_NET": pineSumOf(pineOptionalLine(pineBalance, "AccountsReceivableNet"),
		pineOptionalLine(pineBalance, "AccountsReceivableDuefromRelatedPartiesNet"), pineOptionalLine(pineBalance, "BillsReceivableNet"),
		pineOptionalLine(pineBalance, "OtherReceivable"), pineOptionalLine(pineBalance, "OtherReceivablesDueFromRelatedParties")),
	"OTHER_RECEIVABLES": pineSumOf(pineOptionalLine(pineBalance, "OtherReceivable"),
		pineOptionalLine(pineBalance, "OtherReceivablesDueFromRelatedParties")),
	"ACCOUNTS_PAYABLE": pineSumOf(pineOptionalLine(pineBalance, "AccountsPayable"),
		pineOptionalLine(pineBalance, "AccountsPayableToRelatedParties")),
	"PREPAID_EXPENSES":                  pineSumOf(pineLine(pineBalance, "Prepayments")),
	"OTHER_CURRENT_ASSETS_TOTAL":        pineSumOf(pineLine(pineBalance, "OtherCurrentAssets")),
	"OTHER_CURRENT_LIABILITIES":         pineSumOf(pineLine(pineBalance, "OtherCurrentLiabilities")),
	"INTANGIBLES_NET":                   pineSumOf(pineLine(pineBalance, "IntangibleAssets")),
	"INVESTMENTS_IN_UNCONCSOLIDATE":     pineSumOf(pineLine(pineBalance, "InvestmentAccountedForUsingEquityMethod")),
	"DEFERRED_INCOME_CURRENT":           pineSumOf(pineLine(pineBalance, "CurrentContractLiabilities")),
	"PROVISION_F_RISKS":                 pineSumOf(pineLine(pineBalance, "CurrentProvisions")),
	"SHORT_TERM_DEBT_EXCL_CURRENT_PORT": pineSumOf(pineLine(pineBalance, "ShorttermBorrowings")),
	"SHORT_TERM_DEBT":                   pineSumOf(pineShortTermDebt...),
	"LONG_TERM_DEBT":                    pineSumOf(pineLongTermDebt...),
	"TOTAL_DEBT":                        pineSumOf(pineTotalDebt...),
	"NET_DEBT":                          pineSumOf(append(append([]pineTerm{}, pineTotalDebt...), pineNegatedLine(pineBalance, "CashAndCashEquivalents"))...),
	// Income statement lines.
	"INCOME_TAX":               pineSumOf(pineLine(pineIncome, "TAX")),
	"MINORITY_INTEREST_EXP":    pineSumOf(pineLine(pineIncome, "NoncontrollingInterests")),
	"NET_INCOME_BEF_DISC_OPER": pineSumOf(pineLine(pineIncome, "IncomeFromContinuingOperations")),
	"DISCONTINUED_OPERATIONS":  pineSumOf(pineLine(pineIncome, "IncomeLossFromDiscontinuedOperation")),
	"EBIT":                     pineSumOf(pineEBIT...),
	"EBITDA":                   pineSumOf(pineEBITDA...),
	// Cash flow lines. Outflows keep the statement's negative sign.
	"CAPITAL_EXPENDITURES": pineSumOf(pineLine(pineCash, "PropertyAndPlantAndEquipment")),
	"FREE_CASH_FLOW":       pineSumOf(pineFreeCashFlow...),
	"DEPRECIATION":         pineSumOf(pineLine(pineCash, "Depreciation")),
	// The native income-statement D&A is the cash-flow depreciation and
	// amortization with an expense sign, and cost of goods excluding D&A is
	// the signed cost of goods sold net of it (TSMC daily probe, 2026-12-03).
	"DEPRECIATION_DEPLETION": pineSumOf(pineLine(pineCash, "Depreciation")),
	"DEP_AMORT_EXP_INCOME_S": pineSumOf(pineNegatedOptionalLine(pineCash, "Depreciation"),
		pineNegatedOptionalLine(pineCash, "AmortizationExpense")),
	// Both use the site's signed cost of goods: TradingView's definitions hold
	// on every native period of both issuers with the native cost of goods.
	"COST_OF_GOODS_EXCL_DEP_AMORT": pineSumOf(pineFieldOf("COST_OF_GOODS"),
		pineOptionalLine(pineCash, "Depreciation"), pineOptionalLine(pineCash, "AmortizationExpense")),
	"AMORTIZATION": pineSumOf(pineLine(pineCash, "AmortizationExpense")),
	// Research and development expenses with an expense sign, and their share
	// of revenue in percent: MediaTek's and TSMC's MOPS statements give the
	// native amounts (2024 Q3: 33,260,937 and 52,783,826 thousand).
	"RESEARCH_AND_DEV": pineSumOf(pineTerm{pineMOPSIncome, "6300", -1, false}),
	// Operating expenses, research included, without the depreciation and
	// amortization moved into the cost of goods, with an expense sign; the
	// other selling, general and administrative expenses exclude research.
	// MediaTek's native amounts on every quarter from 2020 and Chunghwa
	// Telecom's 2024 Q2 are its MOPS operating expenses less the note's
	// operating depreciation and amortization.
	"SELL_GEN_ADMIN_EXP_TOTAL": pineSumOf(append([]pineTerm{{pineMOPSIncome, "6000", -1, false}}, pineOperatingDA...)...),
	"OPERATING_EXPENSES":       pineSumOf(append([]pineTerm{{pineMOPSIncome, "6000", -1, false}}, pineOperatingDA...)...),
	"SELL_GEN_ADMIN_EXP_OTHER": pineSumOf(append([]pineTerm{{pineMOPSIncome, "6000", -1, false}, {pineMOPSIncome, "6300", 1, false}}, pineOperatingDA...)...),
	"RESEARCH_AND_DEVELOP_TO_REVENUE": pineRatioOf([]pineTerm{{pineMOPSIncome, "6300", 1, false}},
		[]pineTerm{pineFieldOf("TOTAL_REVENUE")}, 100, "percent"),
	"CASH_FLOW_DEPRECATION_N_AMORTIZATION": pineSumOf(pineOptionalLine(pineCash, "Depreciation"), pineOptionalLine(pineCash, "AmortizationExpense")),
	"ISSUANCE_OF_LONG_TERM_DEBT":           pineSumOf(pineLine(pineCash, "ProceedsFromLongTermDebt")),
	"REDUCTION_OF_LONG_TERM_DEBT": pineSumOf(pineOptionalLine(pineCash, "RepaymentOfLongTermDebt"),
		pineOptionalLine(pineCash, "RedemptionOfBonds")),
	// Ratios.
	"DEBT_TO_EQUITY":           pineRatioOf(pineTotalDebt, []pineTerm{pineLine(pineBalance, "Equity")}, 1, "ratio"),
	"DEBT_TO_ASSET":            pineRatioOf(pineTotalDebt, []pineTerm{pineLine(pineBalance, "TotalAssets")}, 1, "ratio"),
	"LONG_TERM_DEBT_TO_EQUITY": pineRatioOf(pineLongTermDebt, []pineTerm{pineLine(pineBalance, "Equity")}, 1, "ratio"),
	"LONG_TERM_DEBT_TO_ASSETS": pineRatioOf(pineLongTermDebt, []pineTerm{pineLine(pineBalance, "TotalAssets")}, 1, "ratio"),
	"CASH_TO_DEBT":             pineRatioOf([]pineTerm{pineLine(pineBalance, "CashAndCashEquivalents")}, pineTotalDebt, 1, "ratio"),
	"EBITDA_MARGIN":            pineRatioOf(pineEBITDA, []pineTerm{pineLine(pineIncome, "Revenue")}, 100, "percent"),
	// TradingView reports this one as a fraction of revenue, not a percent.
	"COGS_TO_REVENUE":       pineRatioOf([]pineTerm{pineNegatedFieldOf("COST_OF_GOODS")}, []pineTerm{pineFieldOf("TOTAL_REVENUE")}, 1, "ratio"),
	"FREE_CASH_FLOW_MARGIN": pineRatioOf(pineFreeCashFlow, []pineTerm{pineLine(pineIncome, "Revenue")}, 100, "percent"),
}

// pineDerivedComponent returns one provider line for the requested fiscal
// period, keyed by the Taipei date of the bar that carries it. A balance line
// in a trailing-year request takes its quarter-end value.
func (s *Server) pineDerivedComponent(ctx context.Context, code, end, exchange string, term pineTerm, period string) (map[string]float64, error) {
	var query string
	switch term.dataset {
	case pineField, pineTrailingField, pineMOPSIncome, pineMOPSFunction, pineMOPSPreferred, pineOutstandingShares, pineEarningsShare:
		return nil, nil // read by pineFieldComponent, pineMOPSIncomeComponent, pinePreferredComponent and pineRestatementTerm
	case pineIssuedShares:
		rows, err := s.S.DB.Query(ctx, `SELECT date::text,(payload->>$3)::float8 FROM dataset_records
			WHERE dataset=$1 AND symbol=$2 AND date<=$4::date AND jsonb_typeof(payload->$3)='number'`, term.dataset, code, term.key, end)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		values := map[string]float64{}
		for rows.Next() {
			var date string
			var value float64
			if err := rows.Scan(&date, &value); err != nil {
				return nil, err
			}
			values[date] = value
		}
		return values, rows.Err()
	}
	args := []any{code, end, exchange, term.dataset, term.key}
	switch {
	case term.dataset == pineCash:
		query = pineGenericCashFlowPeriods + pineCashFlowFiscalClose
		if period == "FH" {
			query = pineGenericCashFlowPeriods + pineFinancialAnchor
		}
		args = append(args, period, "[]")
	default:
		if term.dataset == pineBalance && period == "TTM" {
			period = "FQ"
		}
		query = pineGenericFinancialRows + pineFiscalCloseFinancialAnchor
		if period == "FH" {
			query = pineGenericFinancialRows + pineFinancialAnchor
		}
		args = append(args, period, "[]", "")
	}
	rows, err := s.S.DB.Query(ctx, `SELECT x.event_date::text,x.value FROM (`+query+`) AS x(event_time,value,event_date)
		WHERE x.value IS NOT NULL AND x.event_time<=now()`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	values := map[string]float64{}
	for rows.Next() {
		var date string
		var value float64
		if err = rows.Scan(&date, &value); err != nil {
			return nil, err
		}
		values[date] = value
	}
	return values, rows.Err()
}

// pineDerivedSum adds the terms on one date exactly. It reports false when a
// required term is absent, or when every term is absent.
func pineDerivedSum(terms []pineTerm, components map[pineTerm]map[string]float64, date string) (float64, bool) {
	sum, present := 0.0, false
	for _, term := range terms {
		value, ok := components[term][date]
		if !ok {
			if !term.optional {
				return 0, false
			}
			continue
		}
		sum += term.sign * value
		present = true
	}
	return sum, present
}

func (s *Server) writePineDerivedFinancial(w http.ResponseWriter, r *http.Request, key pineSeriesKey, exchange, code, end string, derived pineDerivedFinancial) {
	var kind string
	err := s.S.DB.QueryRow(r.Context(), `SELECT kind FROM instruments WHERE symbol=$1 AND
		CASE market WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' WHEN 'emerging' THEN 'TPEX' END=$2`, code, exchange).Scan(&kind)
	if err != nil {
		fail(w, 404, "本站找不到指定交易所與商品")
		return
	}
	items, err := s.pineDerivedItems(r, key, exchange, code, end, derived)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "dataset": "本站財報科目推算", "unit": derived.unit})
}

// pineDerivedItems computes a derived financial series, without half years of
// a quarterly reporter.
func (s *Server) pineDerivedItems(r *http.Request, key pineSeriesKey, exchange, code, end string, derived pineDerivedFinancial) ([]pineEventPoint, error) {
	components := map[pineTerm]map[string]float64{}
	dates := map[string]bool{}
	terms := append(append([]pineTerm{}, derived.numerator...), derived.denominator...)
	for _, term := range terms {
		if _, done := components[term]; done {
			continue
		}
		values, err := s.pineDerivedComponent(r.Context(), code, end, exchange, term, key.Period)
		switch term.dataset {
		case pineField:
			values, err = s.pineFieldComponent(r, term.key, "")
		case pineTrailingField:
			values, err = s.pineTrailingFieldComponent(r, term.key)
		case pineMOPSIncome:
			values, err = s.pineMOPSIncomeComponent(r, pineMOPSIncome, code, end, term.key, "value", key.Period)
		case pineOutstandingShares, pineEarningsShare:
			values, err = s.pineRestatementTerm(r, term, code, end, exchange, key.Period)
		case pineMOPSFunction:
			nature, column, _ := strings.Cut(term.key, ":")
			values, err = s.pineMOPSIncomeComponent(r, pineMOPSFunction, code, end, nature, column, key.Period)
		case pineMOPSPreferred:
			values, err = s.pinePreferredComponent(r.Context(), code, end, exchange, key.Period)
		}
		if err != nil {
			return nil, err
		}
		components[term] = values
		for date := range values {
			dates[date] = true
		}
	}
	ordered := make([]string, 0, len(dates))
	for date := range dates {
		ordered = append(ordered, date)
	}
	sort.Strings(ordered)
	newYork, _ := time.LoadLocation("America/New_York")
	items := []pineEventPoint{}
	for _, date := range ordered {
		value, ok := pineDerivedSum(derived.numerator, components, date)
		if !ok {
			continue
		}
		if math.IsNaN(value) {
			// A period whose operands are known to be unknown clears the
			// previous period's value.
			if day, err := time.ParseInLocation(time.DateOnly, date, newYork); err == nil && key.Period != "FH" {
				items = append(items, pineEventPoint{Time: day.UnixMilli()})
			}
			continue
		}
		if len(derived.denominator) > 0 {
			divisor, ok := pineDerivedSum(derived.denominator, components, date)
			if !ok {
				continue
			}
			if divisor == 0 {
				// An undefined ratio clears the previous period's value.
				if day, err := time.ParseInLocation(time.DateOnly, date, newYork); err == nil && key.Period != "FH" {
					items = append(items, pineEventPoint{Time: day.UnixMilli()})
				}
				continue
			}
			switch derived.rounding {
			case pineMillionsRatio:
				value = value / 1_000_000 / (divisor / 1_000_000) * derived.scale
			case pineFixed5:
				value, _ = strconv.ParseFloat(strconv.FormatFloat(value/divisor*derived.scale, 'f', 5, 64), 64)
			default:
				// TradingView stores most ratios to 15 significant digits.
				value, _ = strconv.ParseFloat(strconv.FormatFloat(value/divisor*derived.scale, 'g', 15, 64), 64)
			}
		} else if derived.unit == "TWD" {
			// TradingView's standardized statements keep each period's amount
			// in millions: a quarter, a year or a trailing year plots as the
			// double nearest its exact amount in millions, times a million
			// (TSMC amortization: 2094.758 million plots as 2094757999.9999998,
			// a trailing 8416.092 million as 8416092000.000001).
			value = value / 1_000_000 * 1_000_000 * derived.scale
		} else {
			value *= derived.scale
		}
		// The anchors of the statement queries: the fiscal close in New York for
		// quarters, years and trailing years, the next Taipei session for halves.
		day, err := time.ParseInLocation(time.DateOnly, date, newYork)
		if err != nil {
			continue
		}
		if key.Period == "FH" {
			day, _ = time.ParseInLocation(time.DateOnly, date, realtime.Taipei)
			day = day.Add(9 * time.Hour)
		}
		v := value
		items = append(items, pineEventPoint{Time: day.UnixMilli(), Value: &v})
	}
	if key.Period == "FH" {
		return s.pineWithoutQuarterlyHalves(r.Context(), code, items)
	}
	return items, nil
}

// pineFieldComponent is the site's series for a supported financial ID in the
// period of the request, keyed by the New York date of each point (the fiscal
// close of a quarter, a year or a trailing year). An unanswered request leaves
// the operand absent.
func (s *Server) pineFieldComponent(r *http.Request, field, period string) (map[string]float64, error) {
	points, err := s.pineFieldPoints(r, field, period)
	values := map[string]float64{}
	newYork, _ := time.LoadLocation("America/New_York")
	for _, point := range points {
		values[time.UnixMilli(point.Time).In(newYork).Format(time.DateOnly)] = *point.Value
	}
	return values, err
}

// pineTrailingFieldComponent sums each four consecutive quarters of the site's
// quarterly series, keyed by the New York date of the last one. A curated
// issuer's diluted net income over a trailing year is the sum of its four
// quarterly amounts on every native period of Hon Hai and GlobalWafers.
func (s *Server) pineTrailingFieldComponent(r *http.Request, field string) (map[string]float64, error) {
	points, err := s.pineFieldPoints(r, field, "FQ")
	values := map[string]float64{}
	newYork, _ := time.LoadLocation("America/New_York")
	for i := 3; i < len(points); i++ {
		sum, consecutive := 0.0, true
		for back := 0; back < 4; back++ {
			end, _ := time.Parse(time.DateOnly, pineStatementPeriod(points[i]))
			expected := time.Date(end.Year(), end.Month()-time.Month(3*back)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
			consecutive = consecutive && pineStatementPeriod(points[i-back]) == expected.Format(time.DateOnly)
			sum += *points[i-back].Value
		}
		if consecutive {
			values[time.UnixMilli(points[i].Time).In(newYork).Format(time.DateOnly)] = sum
		}
	}
	return values, err
}

// pineFieldPoints is the site's series for a supported financial ID, in the
// request's period or the given one, without missing values.
func (s *Server) pineFieldPoints(r *http.Request, field, period string) ([]pineEventPoint, error) {
	request := r.Clone(r.Context())
	query := request.URL.Query()
	query.Set("field", field)
	if period != "" {
		query.Set("period", period)
	}
	request.URL.RawQuery = query.Encode()
	recorder := &pineRecorder{header: http.Header{}, status: 200}
	s.pineEventSeries(recorder, request)
	var series struct {
		Items []pineEventPoint `json:"items"`
	}
	if recorder.status != 200 || json.Unmarshal(recorder.body.Bytes(), &series) != nil {
		return nil, nil
	}
	points := []pineEventPoint{}
	for _, point := range series.Items {
		if point.Value != nil {
			points = append(points, point)
		}
	}
	return points, nil
}

// pinePreferredComponent is the preference share capital at the end of each
// period, on the dates of the equity that it is part of.
func (s *Server) pinePreferredComponent(ctx context.Context, code, end, exchange, period string) (map[string]float64, error) {
	rows, err := s.S.DB.Query(ctx, `SELECT date::text,(payload->>'value')::float8 FROM dataset_records
		WHERE dataset=$1 AND symbol=$2 AND date<$3::date AND jsonb_typeof(payload->'value')='number'`, pineMOPSPreferred, code, end)
	if err != nil {
		return nil, err
	}
	stated := map[string]float64{}
	for rows.Next() {
		var date string
		var value float64
		if err := rows.Scan(&date, &value); err != nil {
			rows.Close()
			return nil, err
		}
		stated[date] = value
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(stated) == 0 {
		return nil, err
	}
	equity, err := s.pineDerivedComponent(ctx, code, end, exchange, pineEquityPeriods, period)
	values := map[string]float64{}
	for date := range equity {
		if value, ok := stated[pinePeriodOfBar(date)]; ok {
			values[date] = value
		}
	}
	return values, err
}

// pineMOPSIncomeComponent is an account of the MOPS income statements, or a
// column of a nature in the report notes by function, for the requested
// period: a quarter (the fourth is the year less the first three), a fiscal
// year or a trailing year. Each period takes the date of the site's revenue
// for that period, so it is visible when the statements are.
func (s *Server) pineMOPSIncomeComponent(r *http.Request, dataset, code, end, account, column, period string) (map[string]float64, error) {
	rows, err := s.S.DB.Query(r.Context(), `SELECT date::text,(payload->>'months')::int,(payload->>$5)::float8
		FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND payload->>'type'=$3 AND date<$4::date
		  AND jsonb_typeof(payload->$5)='number'`, dataset, code, account, end, column)
	if err != nil {
		return nil, err
	}
	statements := map[string]map[int]float64{}
	for rows.Next() {
		var date string
		var months int
		var value float64
		if err := rows.Scan(&date, &months, &value); err != nil {
			rows.Close()
			return nil, err
		}
		if statements[date] == nil {
			statements[date] = map[int]float64{}
		}
		statements[date][months] = value
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if dataset == pineMOPSFunction && account == "depreciation" {
		// A note without depreciation by function (TSMC's lists only employee
		// benefits) leaves FactSet's reclassification unknown, so the period
		// has no value; without any note the provider's lines stand alone.
		notes, err := s.S.DB.Query(r.Context(), `SELECT DISTINCT date::text,(payload->>'months')::int FROM dataset_records
			WHERE dataset=$1 AND symbol=$2 AND date<$3::date`, dataset, code, end)
		if err != nil {
			return nil, err
		}
		for notes.Next() {
			var date string
			var months int
			if err := notes.Scan(&date, &months); err != nil {
				notes.Close()
				return nil, err
			}
			if _, ok := statements[date][months]; !ok {
				if statements[date] == nil {
					statements[date] = map[int]float64{}
				}
				statements[date][months] = math.NaN()
			}
		}
		notes.Close()
		if err := notes.Err(); err != nil {
			return nil, err
		}
	}
	quarter := func(date string) (float64, bool) {
		day, err := time.Parse(time.DateOnly, date)
		if err != nil {
			return 0, false
		}
		if day.Month() != 12 {
			value, ok := statements[date][3]
			return value, ok
		}
		year, ok1 := statements[date][12]
		nine, ok2 := statements[time.Date(day.Year(), 9, 30, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)][9]
		return year - nine, ok1 && ok2
	}
	amounts := map[string]float64{}
	for date := range statements {
		day, _ := time.Parse(time.DateOnly, date)
		switch period {
		case "FQ":
			if value, ok := quarter(date); ok {
				amounts[date] = value
			}
		case "FY":
			if value, ok := statements[date][12]; ok && day.Month() == 12 {
				amounts[date] = value
			}
		case "TTM":
			sum, whole := 0.0, true
			for back := 0; back < 4 && whole; back++ {
				prior := time.Date(day.Year(), day.Month()-time.Month(3*back)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
				value, ok := quarter(prior.Format(time.DateOnly))
				sum, whole = sum+value, ok
			}
			if whole {
				amounts[date] = sum
			}
		}
	}
	anchors, err := s.pineFieldPoints(r, "TOTAL_REVENUE", period)
	values := map[string]float64{}
	newYork, _ := time.LoadLocation("America/New_York")
	for _, point := range anchors {
		if value, ok := amounts[pineStatementPeriod(point)]; ok {
			values[time.UnixMilli(point.Time).In(newYork).Format(time.DateOnly)] = value
		}
	}
	return values, err
}
