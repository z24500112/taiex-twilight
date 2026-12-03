package httpapi

import (
	"context"
	"net/http"
	"sort"
	"time"

	"twstock/internal/realtime"
)

const (
	pineIncome  = "TaiwanStockFinancialStatements"
	pineBalance = "TaiwanStockBalanceSheet"
	pineCash    = "TaiwanStockCashFlowsStatement"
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

func pineSumOf(terms ...pineTerm) pineDerivedFinancial {
	return pineDerivedFinancial{numerator: terms, scale: 1, unit: "TWD"}
}

func pineRatioOf(numerator, denominator []pineTerm, scale float64, unit string) pineDerivedFinancial {
	return pineDerivedFinancial{numerator, denominator, scale, unit}
}

// pineGenericFinancialDefinitions are supported financial IDs whose
// TradingView definition combines provider lines for an issuer without curated
// statements. Each held on every quarter of TSMC's and MediaTek's native daily
// output (tmp/infer/infer.mjs): net PPE includes right-of-use assets, which a
// lessee-free issuer does not report.
var pineGenericFinancialDefinitions = map[string]pineDerivedFinancial{
	"PPE_TOTAL_NET": pineSumOf(pineLine(pineBalance, "PropertyPlantAndEquipment"), pineOptionalLine(pineBalance, "RightOfUseAsset")),
}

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
	"COST_OF_GOODS_EXCL_DEP_AMORT": pineSumOf(pineNegatedLine(pineIncome, "CostOfGoodsSold"),
		pineOptionalLine(pineCash, "Depreciation"), pineOptionalLine(pineCash, "AmortizationExpense")),
	"AMORTIZATION":                         pineSumOf(pineLine(pineCash, "AmortizationExpense")),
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
	"COGS_TO_REVENUE":       pineRatioOf([]pineTerm{pineLine(pineIncome, "CostOfGoodsSold")}, []pineTerm{pineLine(pineIncome, "Revenue")}, 1, "ratio"),
	"FREE_CASH_FLOW_MARGIN": pineRatioOf(pineFreeCashFlow, []pineTerm{pineLine(pineIncome, "Revenue")}, 100, "percent"),
}

// pineDerivedComponent returns one provider line for the requested fiscal
// period, keyed by the Taipei date of the bar that carries it. A balance line
// in a trailing-year request takes its quarter-end value.
func (s *Server) pineDerivedComponent(ctx context.Context, code, end, exchange string, term pineTerm, period string) (map[string]float64, error) {
	var query string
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
	components := map[pineTerm]map[string]float64{}
	dates := map[string]bool{}
	for _, term := range append(append([]pineTerm{}, derived.numerator...), derived.denominator...) {
		if _, done := components[term]; done {
			continue
		}
		values, err := s.pineDerivedComponent(r.Context(), code, end, exchange, term, key.Period)
		if err != nil {
			s.dbError(w, err)
			return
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
		if len(derived.denominator) > 0 {
			divisor, ok := pineDerivedSum(derived.denominator, components, date)
			if !ok || divisor == 0 {
				continue
			}
			value /= divisor
		} else {
			// TradingView's standardized statements keep each period's amount
			// in millions: a quarter, a year or a trailing year plots as the
			// double nearest its exact amount in millions, times a million
			// (TSMC amortization: 2094.758 million plots as 2094757999.9999998,
			// a trailing 8416.092 million as 8416092000.000001).
			value = value / 1_000_000 * 1_000_000
		}
		value *= derived.scale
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
		var err error
		if items, err = s.pineWithoutQuarterlyHalves(r.Context(), code, items); err != nil {
			s.dbError(w, err)
			return
		}
	}
	write(w, 200, map[string]any{"items": items, "dataset": "本站財報科目推算", "unit": derived.unit})
}
