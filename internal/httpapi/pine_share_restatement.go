package httpapi

import (
	"context"
	"encoding/json"
	"maps"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// TradingView restates a Taiwan issuer's share count and per-share amounts of
// a past quarter for the share actions that follow the quarter: shares
// outstanding are multiplied, book value and earnings per share divided, by
// the shares that one share of the quarter has become. It was read off the
// daily charts of 98 issuers from 2018 to 2026 (2026-12-27, chart TWSE:8926,
// request.financial and request.dividends with gaps_on):
//
//   - A stock dividend or a rights issue counts on its ex-rights day, a split
//     on its effective day, for every quarter that ends before it, also when
//     the quarter's report came out after it.
//   - One share becomes B(1+free+paid)/(B+paid*issue) shares, with B the last
//     close before the ex-rights day; a stock dividend and a rights issue of
//     the same day count together (2614 on 2026-10-06: 1.15006). Rights priced
//     above the market dilute nothing and are no action (2887 on 2022-06-28,
//     2882 on 2018-06-08).
//   - The product is rounded to 8 decimals: Taiwan Cogeneration (8926) has
//     589,049,000 shares at the end of 2021, which are 675,390,512.40 after
//     1.05004846, 1.05984107 and 1.03027568.
//   - The quarter's own count is the ordinary share capital of its balance
//     sheet over the par value, in thousands of shares, less the shares that
//     the issuer and its subsidiaries hold. The exchange's daily count follows
//     the registration of new shares, one or two quarters later (2884 at the
//     end of June 2026: 16,192,000,000 against 16,174,000,000).
//   - A stock dividend of s TWD gives s over the par value new shares: 5314's
//     1.5785146805 on 2026-08-14, at a par value of NT$0.5, 3.157 of them.
//   - Book value is the common equity over that count, to 5 decimals: every
//     quarter of 2884, 5880, 2885, 2892, 1590, 1216, 2912, 2412 and 6488, but
//     for three that TradingView holds from other statements.
//
// A capital reduction counts from the day its reduced shares trade, by the
// shares that one share became, as in the prices (pine_capital_reductions.go).
// A quarter that ends in the suspension before it is a quarter of old shares
// here: TradingView takes the reduction off twice when the balance sheet has
// the new ones already (2323 at the end of September 2022: 921,588,592 shares
// for the 980,413,495 that the issue has become).
//
// The events are those known by the analysis date, as for the prices. Every
// amount stays on the day it was on: a restatement moves no quarter earlier.

// pineOutstandingShares terms read the restated shares outstanding, and
// pineEarningsShare terms the restated earnings per share, diluted ones for the
// key pineDilutedShare.
const (
	pineOutstandingShares = "pine-outstanding-shares"
	pineEarningsShare     = "pine-earnings-per-share"
	pineDilutedShare      = "diluted"
)

// pineFieldDefinition is the definition of a financial ID that TradingView
// computes from its other fields. Earnings per share have one for quarters:
// their trailing and fiscal years keep their own sources.
func pineFieldDefinition(field, period string) (pineDerivedFinancial, bool) {
	definition, ok := pineGenericFieldDefinitions[field]
	return definition, ok && period != "FH" && (field != "EARNINGS_PER_SHARE_BASIC" || period == "FQ")
}

// pineIssuerFieldDefinition is the definition of such an ID for an issuer
// without curated statements, whose trailing and fiscal years of earnings per
// share and whose diluted earnings per share come from the same reports.
// TradingView's EARNINGS_PER_SHARE is the diluted one.
func pineIssuerFieldDefinition(field, period string) (pineDerivedFinancial, bool) {
	term := pineTerm{pineEarningsShare, "", 1, false}
	switch field {
	case "EARNINGS_PER_SHARE_DILUTED", "EARNINGS_PER_SHARE":
		term.key = pineDilutedShare
	case "EARNINGS_PER_SHARE_BASIC":
	default:
		return pineFieldDefinition(field, period)
	}
	return pineDerivedFinancial{numerator: []pineTerm{term}, scale: 1, unit: "TWD/share"}, period == "FQ" || period == "FY" || period == "TTM"
}

// pineFirstPerShareQuarter is the first quarter with a curated value of a
// field: from then on a quarter without one has none, because its evidence is
// missing or conflicts, and only the quarters before it read the provider
// statements. It is empty for another field and for TSMC's common equity, whose
// provider lines fill any quarter.
func pineFirstPerShareQuarter(symbol, field string) string {
	tsmc := symbol == "TWSE:2330"
	var dated string
	switch field {
	case "EARNINGS_PER_SHARE_BASIC":
		dated = string(pineIssuerEPSSources[symbol])
		if tsmc {
			dated = pineTSMCFinancialEPSJSON
		}
	case "TOTAL_SHARES_OUTSTANDING":
		dated = string(pineIssuerShareBasisSources[symbol])
		if tsmc {
			dated = pineTSMCCommonSharesJSON
		}
	case "BOOK_VALUE_PER_SHARE", "COMMON_EQUITY_TOTAL":
		if tsmc && field == "COMMON_EQUITY_TOTAL" {
			return ""
		}
		// The balance sheets before the first full filing state the total equity
		// alone (Hon Hai's and GlobalWafers' 2021 Q3 and Q4), not the parent's.
		return pineFirstBalanceStating(pineBalanceSheetFilings[symbol], "NoncontrollingInterests", "EquityAttributableToOwnersOfParent")
	default:
		return ""
	}
	var quarters []struct {
		Date string `json:"date"`
	}
	first := ""
	if json.Unmarshal([]byte(dated), &quarters) == nil {
		for _, quarter := range quarters {
			if quarter.Date != "" && (first == "" || quarter.Date < first) {
				first = quarter.Date
			}
		}
	}
	return first
}

// pineFirstBalanceStating is the first period whose filed balance sheet states
// one of the lines.
func pineFirstBalanceStating(filings string, lines ...string) string {
	var reports []struct {
		Period  string                     `json:"period"`
		Balance map[string]json.RawMessage `json:"balance_thousands_twd"`
	}
	first := ""
	if json.Unmarshal([]byte(filings), &reports) != nil {
		return first
	}
	for _, report := range reports {
		for _, line := range lines {
			if report.Balance[line] != nil && (first == "" || report.Period < first) {
				first = report.Period
			}
		}
	}
	return first
}

// The ex-rights days of the dividend policies known by $2, the stock dividend
// in TWD a share, the subscription rate per hundred shares and price, the last
// close before the day, its cash dividend and the exchange's prices. Before the site's prices begin the close is
// the exchange's own on its ex-rights results. A day without trading, such as
// a typhoon day, takes effect on the next one (2884 on 2024-07-25). A rights
// issue that was announced again counts once (pineRepeatedRights).
var pineRightsRows = `
	SELECT COALESCE((SELECT min(p.date) FROM prices p WHERE p.symbol=$1 AND p.date>=latest.date AND p.date<latest.date+14),latest.date)::text,
		latest.date::text,free,rate,price,
		COALESCE((SELECT p.close::float8 FROM prices p WHERE p.symbol=$1 AND p.date<latest.date AND p.close>0 ORDER BY p.date DESC LIMIT 1),exchange.before,0),
		` + pineSameDayCash("$2") + `,exchange.before,exchange.taken
	FROM (SELECT stated.date,stated.free,CASE WHEN ` + pineRepeatedRights("$2") + ` THEN 0 ELSE stated.rate END AS rate,stated.price FROM (
	SELECT DISTINCT ON (payload->>'StockExDividendTradingDate')
		(payload->>'StockExDividendTradingDate')::date AS date,
		(COALESCE((payload->>'StockEarningsDistribution')::numeric,0)
			+COALESCE((payload->>'StockStatutorySurplus')::numeric,0))::float8 AS free,
		COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionRate','')::numeric,0)::float8 AS rate,
		COALESCE(NULLIF(payload->>'CashIncreaseSubscriptionpRrice','')::numeric,0)::float8 AS price
	FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockDividend'
		AND payload->>'StockExDividendTradingDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
		AND (payload->>'StockExDividendTradingDate')::date<=$2::date
		AND COALESCE(NULLIF(payload->>'AnnouncementDate',''),payload->>'StockExDividendTradingDate')<=to_char($2::date,'YYYY-MM-DD')
		AND NOT (payload->>'StockExDividendTradingDate'=ANY($3::text[]))
	ORDER BY payload->>'StockExDividendTradingDate',payload->>'AnnouncementDate' DESC,
		payload->>'AnnouncementTime' DESC NULLS LAST,revision DESC
) stated) latest ` + pineExchangeRights + ` WHERE free>0 OR rate>0 ORDER BY latest.date`

// pineRightsDay is a row of pineRightsRows; Exchange and Taken are the
// exchange's own close before the day and what it took off it.
type pineRightsDay struct {
	Effective, Day                  string
	Free, Rate, Issue, Before, Cash float64
	Exchange, Taken                 *float64
}

func (s *Server) pineRightsDays(ctx context.Context, code, end, symbol string) ([]pineRightsDay, error) {
	rows, err := s.S.DB.Query(ctx, pineRightsRows, code, end, pineCancelledActionDays(symbol, pineAnalysisCutoff(end)))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[pineRightsDay])
}

// pineRightsRatio is the shares that one share becomes by free new shares and
// paid ones at issue TWD, both per share, when it last closed at before.
func pineRightsRatio(free, paid, issue, before float64) float64 {
	if paid <= 0 || issue <= 0 || before <= 0 {
		return 1 + free
	}
	if ratio := before * (1 + free + paid) / (before + paid*issue); ratio > 1+free {
		return ratio
	}
	return 1 + free
}

// pineShareRestatements are the shares that one share becomes on each day of a
// share action, up to and including the analysis date, and the issue's par
// value and capital reductions.
func (s *Server) pineShareRestatements(ctx context.Context, code, end, exchange, kind string) (map[string]float64, pineIssueTerms, error) {
	var terms pineIssueTerms
	symbol := exchange + ":" + code
	registered := map[string]bool{}
	retained := map[string]float64{}
	for _, n := range pineShareActions {
		if n.Symbol == symbol {
			registered[n.Date] = true
			if n.RetainedPerThousand > 0 {
				retained[n.Date] = n.RetainedPerThousand / 1000
			}
		}
	}
	ratios, err := s.pineShareFactors(ctx, code, end, exchange, kind, pineShareRegisterStart(symbol))
	if err != nil {
		return nil, terms, err
	}
	for day := range ratios {
		if exact := retained[day]; exact > 0 {
			ratios[day] = exact
		}
	}
	if kind != "stock" {
		return ratios, terms, nil
	}
	if terms.par, err = s.pineParValue(ctx, code, end, exchange, ratios); err != nil {
		return nil, terms, err
	}
	if terms.reductions, err = s.pineCapitalReductions(ctx, code, end, exchange, terms.par); err != nil {
		return nil, terms, err
	}
	for _, reduction := range terms.reductions {
		if !registered[reduction.Date] {
			ratios[reduction.Date] = reduction.Retained
		}
	}
	days, err := s.pineRightsDays(ctx, code, end, symbol)
	if err != nil {
		return nil, terms, err
	}
	for _, right := range days {
		day := right.Day
		free := right.Free / terms.par.before(day)
		issue := pineShareTerms{Free: free, Paid: right.Rate / 100, Issue: right.Issue, Cash: right.Cash}.subscriptionPrice(right.Exchange, right.Taken)
		ratio := pineRightsRatio(free, right.Rate/100, issue, right.Before)
		if split := terms.par.splits[day]; split > 0 {
			ratio *= split
		}
		// A registered action states the ratio of TradingView's own splits, cut
		// to three decimals. Where the policy's terms do not give it (3311 on
		// 2025-06-19: 1.065 against 1.081), the subscription price was another.
		if known := ratios[day]; registered[day] && math.Abs(known-ratio) > .0015 {
			ratio = known
		}
		delete(ratios, day)
		if ratio != 1 {
			ratios[right.Effective] = ratio
		}
	}
	return ratios, terms, nil
}

// pineRestatement is the shares that one share at the end of a period has
// become since.
func pineRestatement(ratios map[string]float64, period string) float64 {
	product := 1.0
	for _, day := range pineActionDays(ratios) {
		if day > period {
			product *= ratios[day]
		}
	}
	return math.Round(product*1e8) / 1e8
}

// pineParValues are the par values of Taiwan listings in TWD.
var pineParValues = []float64{10, 5, 2.5, 2, 1, .5, .4, .25, .2, .1}

// pinePar is an issue's par value: the one before its first split, and the
// splits that divided it since. An issue whose capital fits no par value, such
// as one in another currency, has none. It holds from the first quarter that
// gives it: the site's records of splits begin in 2021, and 8070 divided its
// NT$10 by ten in August 2020 (TradingView's 1.029 of 2013-07-29 is at NT$10).
type pinePar struct {
	first  float64
	splits map[string]float64
	since  string
}

// at is the par value at the end of a day.
func (p pinePar) at(day string) float64 {
	par := p.first
	for split, ratio := range p.splits {
		if split <= day {
			par /= ratio
		}
	}
	return par
}

// before is the par value of a stock dividend with its ex-rights day on day:
// NT$10 when the statements do not tell.
func (p pinePar) before(day string) float64 {
	if p.first <= 0 || day < p.since {
		return 10
	}
	return p.at(day)
}

// pineParOf reads the par value off the ordinary share capital and the
// exchange's count of issued shares of each period. One quarter can mislead:
// the capital counts new and cancelled shares before the exchange does, and a
// private placement that it never lists. Splits aside the par value is the
// same all along, so it is the one that most quarters give.
func pineParOf(capital, issued, splits map[string]float64) pinePar {
	par := pinePar{splits: splits}
	unsplit := pinePar{first: 1, splits: splits}
	counts, since := map[float64]int{}, map[float64]string{}
	quarters := 0
	for date, amount := range capital {
		if amount <= 0 || issued[date] <= 0 {
			continue
		}
		quarters++
		stated := amount / issued[date]
		for _, candidate := range pineParValues {
			if math.Abs(stated/candidate-1) < .02 {
				first := math.Round(candidate/unsplit.at(pinePeriodOfBar(date))*1e4) / 1e4
				counts[first]++
				if since[first] == "" || date < since[first] {
					since[first] = date
				}
			}
		}
	}
	most := 0
	for _, candidate := range slices.Sorted(maps.Keys(counts)) {
		if counts[candidate] >= most {
			par.first, par.since, most = candidate, since[candidate], counts[candidate]
		}
	}
	if most*3 < quarters {
		par.first, par.since = 0, ""
	}
	return par
}

// pineParValue is an issue's par value over its site history.
func (s *Server) pineParValue(ctx context.Context, code, end, exchange string, ratios map[string]float64) (pinePar, error) {
	splits := map[string]float64{}
	rows, err := s.S.DB.Query(ctx, `SELECT DISTINCT date::text FROM dataset_records WHERE symbol=$1 AND date<=$2::date
		AND dataset IN ('TaiwanStockSplitPrice','TaiwanStockParValueChange')`, code, end)
	if err != nil {
		return pinePar{}, err
	}
	for rows.Next() {
		var day string
		if err := rows.Scan(&day); err != nil {
			rows.Close()
			return pinePar{}, err
		}
		if ratios[day] > 0 {
			splits[day] = ratios[day]
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return pinePar{}, err
	}
	for _, n := range pineSplitNotices {
		if n.Symbol == exchange+":"+code && ratios[n.Date] > 0 {
			splits[n.Date] = ratios[n.Date]
		}
	}
	issued, err := s.pineDerivedComponent(ctx, code, end, exchange, pineIssued, "FQ")
	if err != nil {
		return pinePar{}, err
	}
	capital, err := s.pineDerivedComponent(ctx, code, end, exchange, pineLine(pineBalance, "OrdinaryShare"), "FQ")
	if err != nil {
		return pinePar{}, err
	}
	return pineParOf(capital, issued, splits), nil
}

// pinePeriodShares is an issuer's own shares outstanding at the end of a
// period, from its ordinary share capital and par value, the exchange's count
// of its issued shares and the shares held by the issuer and its subsidiaries.
// A balance sheet before the reduced shares trade may have them already;
// until then the prices are for the shares that the exchange still counts.
func pinePeriodShares(capital, par, issued, held float64, thousands, reducing bool) float64 {
	if issued <= 0 {
		return 0
	}
	count := issued
	if capital > 0 && par > 0 {
		if stated := math.Round(capital/par/1000) * 1000; math.Abs(stated-issued) >= 1000 && (stated > issued || !reducing) {
			count = stated
		}
	}
	if thousands {
		count = math.Round(count/1000) * 1000
	}
	return count - held
}

// pineReportedShares is the issuer's own count at the end of each period,
// keyed by the last trading day of the period.
func (s *Server) pineReportedShares(ctx context.Context, code, end, exchange, period string, terms pineIssueTerms) (map[string]float64, error) {
	reductions, err := s.pineReductionDays(ctx, code, end)
	if err != nil {
		return nil, err
	}
	lines := map[string]map[string]float64{}
	for name, term := range map[string]pineTerm{"issued": pineIssued, "capital": pineLine(pineBalance, "OrdinaryShare"), "equity": pineEquityPeriods,
		"held": pineLine(pineBalance, "NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries")} {
		values, err := s.pineDerivedComponent(ctx, code, end, exchange, term, period)
		if err != nil {
			return nil, err
		}
		lines[name] = values
	}
	// The registered filings of the curated issuers count in thousands.
	symbol := exchange + ":" + code
	thousands := symbol == "TWSE:2330" || len(pineMOPSFinancialSources[symbol]) > 0
	shares := map[string]float64{}
	for date := range lines["equity"] {
		quarter := pinePeriodOfBar(date)
		issued := lines["issued"][date]
		for _, reduction := range terms.reductions {
			// The exchange counts reduced shares some days before they trade.
			if reduction.Counted != "" && reduction.Counted <= date && quarter < reduction.Date {
				issued = math.Round(issued / reduction.Retained)
			}
		}
		capital := lines["capital"][date]
		reducing := slices.ContainsFunc(reductions, func(day string) bool {
			if day <= quarter || day > pineMonthsAfter(quarter, 9) {
				return false
			}
			for _, reduction := range terms.reductions {
				if reduction.Date == day {
					return capital < terms.par.at(quarter)*issued*(1+reduction.Retained)/2
				}
			}
			return true
		})
		if count := pinePeriodShares(capital, terms.par.at(quarter), issued, lines["held"][date], thousands, reducing); count > 0 {
			shares[date] = count
		}
	}
	return shares, nil
}

// pineReductionDays are the days on which reduced shares began to trade.
func (s *Server) pineReductionDays(ctx context.Context, code, end string) (days []string, err error) {
	err = s.S.DB.QueryRow(ctx, `SELECT COALESCE(array_agg(DISTINCT date::text),'{}') FROM dataset_records
		WHERE symbol=$1 AND date<=$2::date AND dataset='TaiwanStockCapitalReductionReferencePrice'`, code, end).Scan(&days)
	return days, err
}

func pineMonthsAfter(day string, months int) string {
	date, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return day
	}
	return date.AddDate(0, months, 0).Format(time.DateOnly)
}

// pineShareHistory is an issuer's own shares outstanding of each period, and
// what one share has become on each day of a share action.
func (s *Server) pineShareHistory(ctx context.Context, code, end, exchange, period string) (shares, ratios map[string]float64, terms pineIssueTerms, err error) {
	var kind string
	if err = s.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT kind FROM instruments WHERE symbol=$1),'')`, code).Scan(&kind); err != nil {
		return nil, nil, terms, err
	}
	if ratios, terms, err = s.pineShareRestatements(ctx, code, end, exchange, kind); err != nil {
		return nil, nil, terms, err
	}
	shares, err = s.pineReportedShares(ctx, code, end, exchange, period, terms)
	return shares, ratios, terms, err
}

// pineOutstandingComponent is the shares outstanding of each period in shares
// of the analysis date.
func (s *Server) pineOutstandingComponent(ctx context.Context, code, end, exchange, period string) (map[string]float64, error) {
	shares, ratios, _, err := s.pineShareHistory(ctx, code, end, exchange, period)
	for date, count := range shares {
		shares[date] = count * pineRestatement(ratios, pinePeriodOfBar(date))
	}
	return shares, err
}

// pineEarningsComponent is the earnings per share of each period in shares of
// the analysis date, to 4 decimals.
//
// A trailing year is the sum of its four quarters: TradingView's own quarters
// add up to it in 540 of 578 cases of 17 issuers from 2021 Q4 to 2026 Q3
// (2026-12-31), but for some of 2881's and 2887's, whose quarters of 2025 it has
// restated for IFRS 17, and 8926's of one report. A fiscal year is the annual
// report's own amount, over the shares of all its days.
func (s *Server) pineEarningsComponent(ctx context.Context, code, end, exchange, period string, diluted bool) (map[string]float64, error) {
	if period != "FQ" && period != "FY" && period != "TTM" {
		return map[string]float64{}, nil
	}
	reported, err := s.pineDerivedComponent(ctx, code, end, exchange, pineLine(pineIncome, "EPS"), "FQ")
	if err != nil || len(reported) == 0 {
		return reported, err
	}
	income, err := s.pineDerivedComponent(ctx, code, end, exchange, pineLine(pineIncome, "EquityAttributableToOwnersOfParent"), "FQ")
	if err != nil {
		return nil, err
	}
	shares, ratios, terms, err := s.pineShareHistory(ctx, code, end, exchange, "FQ")
	if err != nil {
		return nil, err
	}
	stated, err := s.pineStatedEarnings(ctx, code, end)
	if err != nil {
		return nil, err
	}
	preferred, err := s.pinePreferredComponent(ctx, code, end, exchange, "FQ")
	if err != nil {
		return nil, err
	}
	dates := map[string]string{}
	for date := range reported {
		dates[pinePeriodOfBar(date)] = date
	}
	restated := func(amount float64, quarter string) float64 {
		return math.Round(amount/pineRestatement(ratios, quarter)*1e4) / 1e4
	}
	if period == "FY" {
		years := map[string]float64{}
		for quarter, date := range dates {
			if !strings.HasSuffix(quarter, "-12-31") {
				continue
			}
			annual, profit, whole := 0., 0., true
			for _, each := range pineYearEndingAt(quarter) {
				day, ok := dates[each]
				whole = whole && ok
				annual, profit = annual+reported[day], profit+income[day]
			}
			report, quotient := stated[quarter][12], math.NaN()
			if whole && shares[date] > 0 && profit != 0 {
				quotient = profit / shares[date]
			}
			if report.Known {
				annual = report.Basic
				if became := pineSharesByReport(ratios, quarter); math.Abs(quotient/became-annual) < math.Abs(quotient-annual) && (became > 1.2 || preferred[date] <= 0) {
					annual *= became
				}
			} else if !whole || diluted {
				continue
			} else if math.Abs(reported[date]-quotient) < math.Abs(annual-quotient) {
				annual = reported[date] // the provider's year in its fourth quarter
			}
			if math.Abs(quotient-annual) <= .005+1e-9 {
				annual = quotient
			}
			if diluted {
				annual = report.diluted(annual, .005)
			}
			years[date] = restated(annual, quarter)
		}
		return years, nil
	}
	quarters := pineQuarterEarnings(reported, income, shares, preferred, ratios, terms, stated)
	for date, amount := range quarters {
		quarter := pinePeriodOfBar(date)
		if diluted {
			report, rounding := pineStatedQuarter(stated, quarter)
			if !report.Known {
				delete(quarters, date)
				continue
			}
			amount = report.diluted(amount, rounding)
		}
		quarters[date] = restated(amount, quarter)
	}
	if period == "FQ" {
		return quarters, nil
	}
	// The first trailing years reach back to quarters before the site's prices,
	// which have no bar of their own.
	known, err := s.pineEarlierEarnings(ctx, code, slices.Min(slices.Collect(maps.Keys(dates))))
	if err != nil {
		return nil, err
	}
	for quarter, amount := range known {
		if report, rounding := pineStatedQuarter(stated, quarter); diluted && !report.Known {
			delete(known, quarter)
		} else if diluted {
			known[quarter] = restated(report.diluted(amount, rounding), quarter)
		} else {
			known[quarter] = restated(amount, quarter)
		}
	}
	for date, amount := range quarters {
		known[pinePeriodOfBar(date)] = amount
	}
	trailing := map[string]float64{}
	for quarter, date := range dates {
		sum, whole := 0., true
		for _, each := range pineYearEndingAt(quarter) {
			amount, ok := known[each]
			sum, whole = sum+amount, whole && ok
		}
		if whole {
			trailing[date] = math.Round(sum*1e4) / 1e4
		}
	}
	return trailing, nil
}

// pineEarlierEarnings is the provider's basic earnings per share of the three
// quarters before one, by quarter end.
func (s *Server) pineEarlierEarnings(ctx context.Context, code, quarter string) (map[string]float64, error) {
	rows, err := s.S.DB.Query(ctx, `SELECT date::text,min((payload->>'value')::float8) FROM dataset_records
		WHERE dataset=$1 AND symbol=$2 AND payload->>'type'='EPS' AND date=ANY($3::date[]) AND jsonb_typeof(payload->'value')='number'
		GROUP BY date HAVING count(DISTINCT payload->>'value')=1`, pineIncome, code, pineYearEndingAt(quarter)[1:])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	earlier := map[string]float64{}
	for rows.Next() {
		var date string
		var amount float64
		if err := rows.Scan(&date, &amount); err != nil {
			return nil, err
		}
		earlier[date] = amount
	}
	return earlier, rows.Err()
}

// pineYearEndingAt are the ends of the four quarters up to one.
func pineYearEndingAt(quarter string) []string {
	day, err := time.Parse(time.DateOnly, quarter)
	if err != nil {
		return nil
	}
	var ends []string
	for back := range 4 {
		ends = append(ends, time.Date(day.Year(), day.Month()-time.Month(3*back)+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format(time.DateOnly))
	}
	return ends
}

// pineQuarterEarnings is the basic earnings per share of each quarter in its
// own shares. TradingView's are the net income over the shares outstanding: of
// the 78 issuers compared that had no capital reduction, 987 of 1,549 quarters
// since 2021 are the same to the last decimal and 1,096 within 0.1%. The
// report's own amount has 2 decimals, and the provider's second to fourth
// quarters are differences of year-to-date amounts, which mix share counts in a
// year with a share action
// (2884 in 2019 Q2: 0.40, where its net income is 0.4675 a share). A report
// before a capital reduction can count its shares already (4806 in 2026 Q2:
// -0.09, where a share lost 0.0595). So the quotient stands where it rounds to
// the reported amount, in such years and before such a reduction;
// elsewhere the reported amount does, which counts the shares of the quarter's
// days and not of its last one.
//
// The MOPS statement of a quarter has the three months' own amount, without
// the mixture and after the dividends of preference shares, which the net
// income is before (2887 in 2022 Q2: 0.17 of a net income of 0.204 a share).
func pineQuarterEarnings(reported, income, shares, preferred, ratios map[string]float64, terms pineIssueTerms, stated map[string]map[int]pineStatedEarnings) map[string]float64 {
	quarters, provided := map[string]float64{}, map[string]float64{}
	for date, amount := range reported {
		provided[pinePeriodOfBar(date)] = amount
	}
	for date, amount := range reported {
		quarter := pinePeriodOfBar(date)
		if count, profit := shares[date], income[date]; count > 0 && profit != 0 {
			// A year's fourth quarter is a difference as well, so it stands for
			// the net income only where that has preference dividends in it.
			report, off := pineStatedQuarter(stated, quarter)
			difference := strings.HasSuffix(quarter, "-12-31")
			if report.Known && (!difference || preferred[date] > 0) && !terms.reducing(quarter) && !terms.reducedInYear(quarter) {
				own, quotient, near := report.Basic, profit/count, off+1e-9
				// Shares issued during the year move the two a little more than
				// rounding does (2412 in 2026 Q2: 1.38 and 1.3718).
				if !strings.HasSuffix(quarter, "-03-31") {
					near += .005
				}
				// A report can count a share action of the days before it, such as
				// 6415's split into four in July 2022: 5.53 of 22.00 a share. A
				// stock dividend too small to tell from preference dividends stays.
				if became := pineSharesByReport(ratios, quarter); math.Abs(quotient/became-own) < math.Abs(quotient-own) && (became > 1.2 || preferred[date] <= 0) {
					own, near = own*became, near*became
				}
				if math.Abs(quotient-own) <= near {
					own = quotient
				}
				quarters[date] = own
				continue
			}
			// A first quarter is rounded once, a later one is the difference of
			// two rounded amounts.
			rounding := .01
			if strings.HasSuffix(quarter, "-03-31") {
				rounding = .005
			}
			// The provider has the year in some fourth quarters (2474 in 2024:
			// 19.40, where the quarter earned 5.52).
			if difference && report.Known {
				amount = report.Basic
			} else if difference {
				before := 0.
				for _, each := range pineYearEndingAt(quarter)[1:] {
					before += provided[each]
				}
				if math.Abs(amount-before-profit/count) < math.Abs(amount-profit/count)-rounding {
					amount -= before
				}
			}
			if quotient := profit / count; math.Abs(quotient-amount) <= rounding+1e-9 || pineShareActionInReport(ratios, quarter) || terms.reducing(quarter) {
				amount = quotient
			}
		}
		quarters[date] = amount
	}
	return quarters
}

// pineSharesByReport is what one share of the quarter became by the day its
// report is due: a report counts a stock dividend of the days before it.
func pineSharesByReport(ratios map[string]float64, quarter string) float64 {
	due := pineReportDue(quarter)
	product := 1.
	for day, ratio := range ratios {
		if day > quarter && day <= due {
			product *= ratio
		}
	}
	return product
}

// pineStatedQuarter is the stated earnings of one quarter and how far rounding
// can put them off. The annual report states the year alone.
func pineStatedQuarter(stated map[string]map[int]pineStatedEarnings, quarter string) (pineStatedEarnings, float64) {
	if strings.HasSuffix(quarter, "-12-31") {
		return stated[quarter][12].less(stated[quarter[:4]+"-09-30"][9]), .01
	}
	return stated[quarter][3], .005
}

// pineStatedEarnings is the earnings per share that a report states for a
// duration, in TWD to 2 decimals. A report without a diluted amount, as of a
// loss, has the basic one for it.
type pineStatedEarnings struct {
	Basic, Diluted float64
	Known          bool
}

func (e pineStatedEarnings) less(before pineStatedEarnings) pineStatedEarnings {
	return pineStatedEarnings{e.Basic - before.Basic, e.Diluted - before.Diluted, e.Known && before.Known}
}

// diluted is the diluted amount beside a basic one of more decimals. Only the
// amounts in 2 decimals tell the two apart, so it is within half a cent of
// TradingView's: of 340 quarters of 17 issuers half are within 0.06% and nine
// in ten within 1.2%, and of their trailing years half within 0.05% and nine in
// ten within 0.6% (2026-12-31). In other shares than the report's it takes the
// report's proportion.
func (e pineStatedEarnings) diluted(basic, rounding float64) float64 {
	if basic <= 0 || e.Basic <= 0 || e.Diluted <= 0 || e.Diluted > e.Basic-.001 {
		return basic
	}
	if math.Abs(basic-e.Basic) <= rounding+1e-9 {
		return math.Min(basic, e.Diluted)
	}
	return basic * e.Diluted / e.Basic
}

// pineStatedEarnings reads the MOPS statements by quarter end and months. Each
// industry has its own account codes for the two totals, and one label.
func (s *Server) pineStatedEarnings(ctx context.Context, code, end string) (map[string]map[int]pineStatedEarnings, error) {
	rows, err := s.S.DB.Query(ctx, `SELECT date::text,(payload->>'months')::int,
			min((payload->>'value')::float8/1000) FILTER (WHERE payload->>'label' IN ('Total basic earnings per share','Total primary earnings per share')),
			min((payload->>'value')::float8/1000) FILTER (WHERE payload->>'label'='Total diluted earnings per share')
		FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date<$3::date AND jsonb_typeof(payload->'value')='number'
		  AND payload->>'label' IN ('Total basic earnings per share','Total primary earnings per share','Total diluted earnings per share')
		GROUP BY 1,2`, pineMOPSIncome, code, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	stated := map[string]map[int]pineStatedEarnings{}
	for rows.Next() {
		var date string
		var months int
		var basic, diluted *float64
		if err := rows.Scan(&date, &months, &basic, &diluted); err != nil {
			return nil, err
		}
		if basic == nil {
			continue
		}
		if diluted == nil {
			diluted = basic
		}
		if stated[date] == nil {
			stated[date] = map[int]pineStatedEarnings{}
		}
		stated[date][months] = pineStatedEarnings{*basic, *diluted, true}
	}
	return stated, rows.Err()
}

// pineShareActionInReport is true when a share action falls between the start
// of the quarter's year and the day its report is due.
func pineShareActionInReport(ratios map[string]float64, quarter string) bool {
	due := pineReportDue(quarter)
	if due == "" {
		return false
	}
	for day := range ratios {
		if day > quarter[:4]+"-01-01" && day <= due {
			return true
		}
	}
	return false
}

// pineReportDue is the last day on which a quarter's report is due.
func pineReportDue(quarter string) string {
	year, month, ok := strings.Cut(quarter, "-")
	if !ok || len(month) != 5 {
		return ""
	}
	end, err := time.Parse(time.DateOnly, quarter)
	if err != nil {
		return ""
	}
	if due := map[time.Month]string{3: "-05-31", 6: "-08-31", 9: "-11-30"}[end.Month()]; due != "" {
		return year + due
	}
	return end.AddDate(0, 0, 90).Format(time.DateOnly)
}

// pinePeriodOfBar is the end of the quarter whose last trading day is date.
func pinePeriodOfBar(date string) string {
	newYork, _ := time.LoadLocation("America/New_York")
	day, err := time.ParseInLocation(time.DateOnly, date, newYork)
	if err != nil {
		return date
	}
	return pineStatementPeriod(pineEventPoint{Time: day.UnixMilli()})
}

// pineRestatementTerm reads a term that restates provider lines.
func (s *Server) pineRestatementTerm(r *http.Request, term pineTerm, code, end, exchange, period string) (map[string]float64, error) {
	if term.dataset == pineOutstandingShares {
		return s.pineOutstandingComponent(r.Context(), code, end, exchange, period)
	}
	return s.pineEarningsComponent(r.Context(), code, end, exchange, period, term.key == pineDilutedShare)
}
