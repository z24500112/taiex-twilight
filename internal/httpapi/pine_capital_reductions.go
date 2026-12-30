package httpapi

import (
	"cmp"
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"time"

	"twstock/internal/realtime"
)

// TradingView restates a Taiwan issue for its capital reductions, read on
// 2026-12-27 from the daily charts of the 183 issuers with 212 reductions since
// August 2021 that it still lists (chart TWSE:2603, price adjusted for splits
// and for dividends, request.splits, request.dividends, request.financial):
//
//   - The bars before the reduced shares trade are multiplied by the shares
//     that one share takes after the reduction, and their volume divided by
//     it: Evergreen (2603) keeps 400 shares of a thousand on 2022-09-19, so
//     80.8 of 2022-09-06 is 202. The factor has six significant digits
//     (3095's 10.9276 of 2022-10-31, 3321's 2.32497 of 2023-08-31).
//   - It is the ratio of the shares alone. The exchange's reference price also
//     takes off the cash that a cash reduction pays back: 2603's was 187.
//   - The cash paid back, the par value of the cancelled shares, is a dividend
//     instead: request.dividends has 6 TWD a share for 2603, and prices
//     adjusted for dividends count it. A cash dividend whose ex-date falls in
//     the suspension is added to it (3356 on 2024-11-01: 1.1 and 2.9). A
//     reduction to make up losses pays nothing.
//   - request.splits has the shares kept, cut to three decimals after rounding
//     to six (2/5 for 2603, 159/200 for 2327's 0.7959251). Its day, and the
//     dividend's, is the first day of the suspension.
//   - Shares outstanding, book value and earnings per share of the quarters
//     before it are restated by the shares kept.
//
// The site's records have the exchange's reference price of each reduction and
// not the shares kept, which come from:
//
//  1. The exchange's daily count of issued shares, before and after. It can
//     change for another reason on the same day, or years later when it was not
//     corrected at once (1810, 3064), so it must give the reference price.
//  2. The reference price: the last close, less the cash paid back and the
//     cash dividend, over the shares kept. TWSE cuts it to a cent, TPEx rounds
//     it. Of a price near the par value a cent decides nothing for a cash
//     reduction, which then stays as it was.
//
// All 218 reductions through 2026-12-24 have one: 192 of the 212 compared give
// TradingView's factor, 199 within 0.001%, and the largest difference is 0.05%
// (1441 on 2026-09-29, where TradingView has 861 shares of a thousand and the
// exchange 860.6). They are in
// testdata/pine-tv-taiwan-capital-reductions-20261227.json. A reduction with a
// registered ratio (pineShareActions) keeps it.
//
// The reference price is recorded on the day the reduced shares trade, so an
// analysis date before it knows of no reduction.
type pineCapitalReduction struct {
	Date     string  // the day the reduced shares began to trade
	Observed string  // the first day of the suspension before it
	Retained float64 // the shares that one share became
	Refund   float64 // the cash paid back for one share, in TWD
	Cash     float64 // the cash dividend of the suspension, in TWD a share
	Before   float64 // the last close before the suspension
	Counted  string  // the day the exchange counted the reduced shares, if known
}

// pineReferenceDoubt is the largest half range of a ratio read off a reference
// price: 0.3% of every price before the reduction.
const pineReferenceDoubt = .003

// pineIssuedStep is a day on which the exchange counted fewer shares.
type pineIssuedStep struct {
	Date             string
	Previous, Issued float64
}

// pineReductionNotice is a reduction as the exchange reports it.
type pineReductionNotice struct {
	before, after float64 // the last close and the reference price
	par           float64 // the par value that is paid back, or 0
	cash          float64 // the cash dividend of the suspension
	rounded       bool    // TPEx rounds the reference price, TWSE cuts it
}

// bounds are the prices that the exchange states as the reference price.
func (n pineReductionNotice) bounds() (float64, float64) {
	if n.rounded {
		return n.after - .005, n.after + .005
	}
	return n.after, n.after + .01
}

// gives is true when the shares kept give the reference price.
func (n pineReductionNotice) gives(retained float64) bool {
	if !(retained > 0 && retained < 1) {
		return false
	}
	low, high := n.bounds()
	price := (n.before - n.cash - n.par*(1-retained)) / retained
	return price >= low-1e-4 && price <= high+1e-4
}

// retained are the shares that one share became, from the exchange's counts or
// else from the reference price, and the day of the count. It is 0 when
// neither tells.
func (n pineReductionNotice) retained(steps []pineIssuedStep) (float64, string) {
	if n.before <= 0 || n.after <= 0 {
		return 0, ""
	}
	for _, step := range steps {
		if step.Previous > 0 && n.gives(step.Issued/step.Previous) {
			return step.Issued / step.Previous, step.Date
		}
	}
	low, high := n.bounds()
	kept := func(price float64) float64 { return (n.before - n.cash - n.par) / (price - n.par) }
	middle := kept((low + high) / 2)
	doubt := math.Abs(kept(low)-kept(high)) / 2 / middle
	if !(middle > 0 && middle < 1) || !(doubt <= pineReferenceDoubt) {
		return 0, ""
	}
	return middle, ""
}

// priceFactor is the shares that one share of the bars before the reduction
// counts for, as the price feed carries it.
func (r pineCapitalReduction) priceFactor() float64 {
	factor, _ := strconv.ParseFloat(strconv.FormatFloat(1/r.Retained, 'g', 6, 64), 64)
	return factor
}

// split is the reduction as request.splits states it.
func (r pineCapitalReduction) split() (int, int) {
	return pineThousandths(math.Round(r.Retained*1e6) / 1e6)
}

// pineThousandths is a share ratio cut to three decimals, in lowest terms.
func pineThousandths(ratio float64) (int, int) {
	numerator, denominator := int(math.Floor(ratio*1000+1e-9)), 1000
	a, b := numerator, denominator
	for b != 0 {
		a, b = b, a%b
	}
	return numerator / a, denominator / a
}

// paid is the cash of the first day of the suspension as request.dividends
// has it.
func (r pineCapitalReduction) paid() float64 {
	return pineCashDividend(math.Round(r.Refund*1e6)/1e6) + pineCashDividend(r.Cash)
}

// The reductions through $2 with the venue of the day, the last day of the
// listing before each, the first open day after it and the cash dividend of the
// days between. The provider states a reason in English for TWSE and in Chinese
// for TPEx.
const pineCapitalReductionRows = `
	SELECT r.date::text,observed.day::text,r.before,r.after,r.refund,venue.market='tpex',
		COALESCE((SELECT (p.payload->>'CashEarningsDistribution')::float8+COALESCE((p.payload->>'CashStatutorySurplus')::float8,0)
			FROM dataset_records p WHERE p.symbol=$1 AND p.dataset='TaiwanStockDividend'
			AND p.payload->>'CashExDividendTradingDate'>=to_char(COALESCE(last.date+1,r.date),'YYYY-MM-DD')
			AND p.payload->>'CashExDividendTradingDate'<to_char(r.date,'YYYY-MM-DD')
			AND jsonb_typeof(p.payload->'CashEarningsDistribution')='number'
			ORDER BY p.payload->>'AnnouncementDate' DESC,p.payload->>'AnnouncementTime' DESC NULLS LAST,p.revision DESC LIMIT 1),0)
	FROM (
		SELECT DISTINCT ON (date) date,(payload->>'ClosingPriceonTheLastTradingDay')::float8 AS before,
			(payload->>'PostReductionReferencePrice')::float8 AS after,
			payload->>'ReasonforCapitalReduction' IN ('Cash refund','現金減資') AS refund
		FROM dataset_records WHERE symbol=$1 AND date<=$2::date AND dataset='TaiwanStockCapitalReductionReferencePrice'
			AND jsonb_typeof(payload->'ClosingPriceonTheLastTradingDay')='number'
			AND jsonb_typeof(payload->'PostReductionReferencePrice')='number'
			AND payload->>'ReasonforCapitalReduction' IN ('Cash refund','現金減資','Making up losses','彌補虧損')
		ORDER BY date,record_key
	) r
	CROSS JOIN LATERAL (SELECT ` + actionVenue + ` AS market) venue
	LEFT JOIN LATERAL (SELECT max(p.date) AS date FROM prices p WHERE p.symbol=$1 AND p.date<r.date) last ON true
	CROSS JOIN LATERAL (SELECT COALESCE((SELECT min(c.date) FROM calendar c WHERE c.market='all' AND c.is_open
		AND c.date>last.date AND c.date<r.date),r.date) AS day) observed
	WHERE CASE venue.market WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' END=$3
	ORDER BY r.date`

const pineIssuedSteps = `
	SELECT date::text,previous,issued FROM (
		SELECT date,issued,lag(issued) OVER (ORDER BY date) AS previous FROM (
			SELECT date,(payload->>'NumberOfSharesIssued')::float8 AS issued FROM dataset_records
			WHERE symbol=$1 AND dataset='TaiwanStockShareholding' AND date>=$2::date AND date<=$3::date
				AND jsonb_typeof(payload->'NumberOfSharesIssued')='number'
		) counts
	) steps WHERE previous>issued ORDER BY date`

func pineDaysAfter(day string, days int) string {
	date, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return day
	}
	return date.AddDate(0, 0, days).Format(time.DateOnly)
}

// pineCapitalReductions are the reductions of an issue that an analysis date
// knows of and whose shares kept can be told, with the par value paid back.
func (s *Server) pineCapitalReductions(ctx context.Context, code, end, exchange string, par pinePar) ([]pineCapitalReduction, error) {
	rows, err := s.S.DB.Query(ctx, pineCapitalReductionRows, code, end, exchange)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	reductions, notices := []pineCapitalReduction{}, []pineReductionNotice{}
	for rows.Next() {
		var reduction pineCapitalReduction
		var notice pineReductionNotice
		var refund bool
		if err = rows.Scan(&reduction.Date, &reduction.Observed, &notice.before, &notice.after, &refund, &notice.rounded, &notice.cash); err != nil {
			return nil, err
		}
		if refund {
			notice.par = par.before(reduction.Date)
		}
		reductions, notices = append(reductions, reduction), append(notices, notice)
	}
	rows.Close()
	if err = rows.Err(); err != nil || len(reductions) == 0 {
		return nil, err
	}
	if rows, err = s.S.DB.Query(ctx, pineIssuedSteps, code, min(pineDaysAfter(reductions[0].Date, -90), reductions[0].Observed), end); err != nil {
		return nil, err
	}
	defer rows.Close()
	steps := []pineIssuedStep{}
	for rows.Next() {
		var step pineIssuedStep
		if err = rows.Scan(&step.Date, &step.Previous, &step.Issued); err != nil {
			return nil, err
		}
		steps = append(steps, step)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	known := reductions[:0]
	for i, reduction := range reductions {
		notice := notices[i]
		// The exchange counts the shares a few weeks before they trade at the
		// earliest, or at any time of a longer suspension (8101 did not trade from
		// 2024-08-22 to 2024-11-18 and was counted on 2024-09-13), and the count
		// of one reduction is not that of the next.
		early := min(pineDaysAfter(reduction.Date, -45), reduction.Observed)
		if i > 0 {
			early = max(early, reductions[i-1].Date)
		}
		own := slices.DeleteFunc(slices.Clone(steps), func(step pineIssuedStep) bool {
			return step.Date < early || i+1 < len(notices) && step.Date >= pineDaysAfter(reductions[i+1].Date, -45) && step.Date > reduction.Date
		})
		if reduction.Retained, reduction.Counted = notice.retained(own); reduction.Retained == 0 {
			continue
		}
		reduction.Before, reduction.Cash = notice.before, notice.cash
		reduction.Refund = notice.par * (1 - reduction.Retained)
		known = append(known, reduction)
	}
	return known, nil
}

// pineIssueTerms are what the share actions of an issue need besides their own
// records: the par value that a stock dividend is stated on, and the capital
// reductions.
type pineIssueTerms struct {
	par        pinePar
	reductions []pineCapitalReduction
}

const pineHasReductions = `EXISTS(SELECT 1 FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockCapitalReductionReferencePrice'
	AND date<=NULLIF($2,'')::date)`

// pineIssueTerms reads the terms of a stock through an analysis date. Most
// stocks have neither a stock dividend nor a reduction and need none.
func (s *Server) pineIssueTerms(ctx context.Context, code, end, exchange string) (terms pineIssueTerms, err error) {
	var dividends, reductions bool
	err = s.S.DB.QueryRow(ctx, `SELECT stock AND `+pineStockDividendHistory+`,stock AND `+pineHasReductions+`
		FROM (SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind='stock') AS stock) i`, code, end).Scan(&dividends, &reductions)
	if err != nil || !dividends && !reductions {
		return terms, err
	}
	ratios, err := s.pineShareFactors(ctx, code, end, exchange, "stock", pineShareRegisterStart(exchange+":"+code))
	if err != nil {
		return terms, err
	}
	if terms.par, err = s.pineParValue(ctx, code, end, exchange, ratios); err != nil || !reductions {
		return terms, err
	}
	terms.reductions, err = s.pineCapitalReductions(ctx, code, end, exchange, terms.par)
	return terms, err
}

// reducing is true when reduced shares begin to trade in the nine months after
// a quarter, whose report can count them already.
func (t pineIssueTerms) reducing(quarter string) bool {
	return slices.ContainsFunc(t.reductions, func(reduction pineCapitalReduction) bool {
		return reduction.Date > quarter && reduction.Date <= pineMonthsAfter(quarter, 9)
	})
}

// reducedInYear is true when reduced shares began to trade between the start of
// a quarter's year and its end, whose reports average the two counts.
func (t pineIssueTerms) reducedInYear(quarter string) bool {
	return slices.ContainsFunc(t.reductions, func(reduction pineCapitalReduction) bool {
		return reduction.Date > quarter[:4]+"-01-01" && reduction.Date <= quarter
	})
}

// addCapitalReductions adds the price and volume factors of the reductions in
// the window that no registered action covers, and with dividends the cash paid
// on them.
func (t pineIssueTerms) addCapitalReductions(factors map[string]pineFactor, dividends bool, from, end string, cutoff int64) {
	for _, reduction := range t.reductions {
		if _, exists := factors[reduction.Date]; exists || !pineActionInWindow(reduction.Date, from, end, cutoff) {
			continue
		}
		price := reduction.priceFactor()
		factor := pineFactor{Date: reduction.Date, Price: price, Volume: 1 / price}
		if paid := reduction.paid(); dividends && paid > 0 && reduction.Before > paid {
			factor.CashPrice = math.Round((1-paid/reduction.Before)*1e8) / 1e8
			factor.Price *= factor.CashPrice
		}
		factors[reduction.Date] = factor
	}
}

// withReductionCash adds the cash of the reductions to an issue's dividends, on
// the first day of the suspension. The exchange reports no dividend of a day
// without trading, so an item of the same day is the same cash.
func (t pineIssueTerms) withReductionCash(items []pineEventPoint) []pineEventPoint {
	for _, reduction := range t.reductions {
		cash := reduction.paid()
		opened, err := time.ParseInLocation("2006-01-02 15:04", reduction.Observed+" 09:00", realtime.Taipei)
		if cash == 0 || err != nil {
			continue
		}
		open, close := opened.UnixMilli(), opened.Add(4*time.Hour+30*time.Minute).UnixMilli()
		items = slices.DeleteFunc(items, func(item pineEventPoint) bool { return item.Time == open })
		items = append(items, pineEventPoint{Time: open, Value: &cash, OpenTime: &open, CloseTime: &close, AvailableAt: &open})
	}
	slices.SortStableFunc(items, func(a, b pineEventPoint) int { return cmp.Compare(a.Time, b.Time) })
	return items
}

// pineDerivedActions are the registered share actions with, for request.splits,
// the reductions and the stock dividends of a par value other than NT$10 that
// are not registered. The register's dates and ratios stand.
func (s *Server) pineDerivedActions(ctx context.Context, code, end, exchange string) (string, error) {
	terms, err := s.pineIssueTerms(ctx, code, end, exchange)
	if err != nil {
		return "", err
	}
	symbol := exchange + ":" + code
	taken := map[string]bool{}
	for _, action := range pineShareActions {
		if action.Symbol == symbol {
			taken[action.Date] = true
		}
	}
	for _, notice := range pineSplitNotices {
		if notice.Symbol == symbol {
			taken[notice.Date] = true
		}
	}
	type action struct {
		Symbol      string `json:"symbol"`
		Date        string `json:"date"`
		Observed    string `json:"observed"`
		Published   string `json:"published"`
		Numerator   int    `json:"split_numerator"`
		Denominator int    `json:"split_denominator"`
	}
	derived := []any{}
	add := func(date, observed string, numerator, denominator int) {
		if numerator > 0 && !taken[date] {
			derived = append(derived, action{symbol, date, observed, date, numerator, denominator})
		}
	}
	for _, reduction := range terms.reductions {
		numerator, denominator := reduction.split()
		add(reduction.Date, reduction.Observed, numerator, denominator)
	}
	if terms.par.first > 0 {
		days, err := s.pineRightsDays(ctx, code, end, symbol)
		if err != nil {
			return "", err
		}
		for _, right := range days {
			if par := terms.par.before(right.Day); par != 10 && right.Free > 0 {
				numerator, denominator := pineThousandths(1 + right.Free/par)
				add(right.Day, right.Day, numerator, denominator)
			}
		}
	}
	if len(derived) == 0 {
		return string(pineShareActionJSON), nil
	}
	all := []any{}
	if err = json.Unmarshal(pineShareActionJSON, &all); err != nil {
		return "", err
	}
	joined, err := json.Marshal(append(all, derived...))
	return string(joined), err
}
