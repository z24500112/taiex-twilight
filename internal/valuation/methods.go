package valuation

import (
	"fmt"
	"math"
	"strings"
	"time"
)

const (
	// surveyDays is how long a survey stands before the page calls it stale
	// and the site's own estimate takes its place.
	surveyDays = 90
	// minAnalysts is how many analysts a survey needs to be used: one
	// analyst's number is not a consensus.
	minAnalysts = 2
	// historyYears is how far back the multiples are taken from.
	historyYears = 5
	// minPoints is how many weeks a distribution needs (half a year).
	minPoints = 26
	// minSurveyed is how many weeks a stock must have been surveyed before the
	// consensus takes the place of the site's estimate (a year): the market's
	// multiples of the one do not fit the other, as analysts expect more.
	minSurveyed = 52
	// maxPE leaves out weeks whose estimate was next to nothing.
	maxPE = 100
)

// Case is a method's three prices: the 25th, 50th and 75th percentile of the
// stock's own multiples over its history.
type Case struct {
	Low  float64 `json:"low"`
	Mid  float64 `json:"mid"`
	High float64 `json:"high"`
}

// Method is one way to a price. Without Prices, Reason says why.
type Method struct {
	Prices    *Case    `json:"prices"`
	Multiples *Case    `json:"multiples"`
	Base      *float64 `json:"base"`
	Current   *float64 `json:"current"`
	// Rank is the share of the weeks whose multiple was lower than Current.
	Rank   *float64 `json:"rank,omitempty"`
	Weeks  int      `json:"weeks"`
	Weight float64  `json:"weight"`
	Source string   `json:"source,omitempty"`
	Reason string   `json:"reason,omitempty"`
}

// Forward is the coming twelve months' earnings per share the methods use,
// and where it comes from: "consensus", or "site" when there is no current
// survey or too short a history of them (Surveyed weeks). Consensus is the
// surveyed figure either way.
type Forward struct {
	EPS       float64  `json:"eps"`
	Source    string   `json:"source"`
	Date      string   `json:"date,omitempty"`
	Analysts  int      `json:"analysts,omitempty"`
	Consensus *float64 `json:"consensus"`
	Surveyed  int      `json:"surveyed_weeks"`
}

// BandPoint is one week of the river chart: the close and what one multiple
// is worth that week, by the estimate then possible or the book value.
type BandPoint struct {
	Date  string   `json:"date"`
	Close float64  `json:"close"`
	EPS   *float64 `json:"eps"`
	Book  *float64 `json:"book"`
}

// consensus is the coming twelve months' earnings per share by the latest
// survey no older than surveyDays on day: the rest of the running year (the
// year's median less what is reported) and the share of the next year that
// completes twelve months.
func (v view) consensus(year []Period) (float64, *Survey) {
	if year == nil {
		return math.NaN(), nil
	}
	day, err := time.Parse(time.DateOnly, v.day)
	if err != nil {
		return math.NaN(), nil
	}
	oldest := day.AddDate(0, 0, -surveyDays).Format(time.DateOnly)
	var latest *Survey
	for i := range v.company.Surveys {
		s := &v.company.Surveys[i]
		if s.Kind == "eps" && s.Date <= v.day && s.Date >= oldest && s.Analysts >= minAnalysts {
			latest = s
		}
	}
	if latest == nil {
		return math.NaN(), nil
	}
	median := func(year int) float64 {
		for _, e := range latest.Detail.EPS {
			if e.Year == year {
				return value(e.Median)
			}
		}
		return math.NaN()
	}
	end := monthIndex(year[0].End)
	done := end%12 + 1 // months of the last report's year already reported
	first := end / 12
	if done == 12 {
		return median(first + 1), latest
	}
	reported, months := 0.0, 0
	for _, p := range year {
		if months >= done {
			break
		}
		reported += value(p.EPS)
		months += p.Months
	}
	rest := median(first) - reported
	// The surveyed year can be behind the reports: then the year's remaining
	// months are taken at the year's rate.
	if finite(rest) && rest < 0 && median(first) > 0 {
		rest = median(first) * float64(12-done) / 12
	}
	return rest + median(first+1)*float64(done)/12, latest
}

func cases(values []float64) *Case {
	return &Case{quantile(values, 0.25), quantile(values, 0.5), quantile(values, 0.75)}
}

func (c Case) times(v float64) *Case  { return &Case{c.Low * v, c.Mid * v, c.High * v} }
func (c Case) divide(v float64) *Case { return &Case{v / c.High, v / c.Mid, v / c.Low} }
func isFinance(industry string) bool  { return strings.Contains(industry, "金融") }
func book(p Point) float64            { return p.Close / p.PB }
func weeksAgo(day string, y int) string {
	t, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return ""
	}
	return t.AddDate(-y, 0, 0).Format(time.DateOnly)
}

// Character is how a company's earnings behave, which decides the weights.
type Character struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Why  string `json:"why"`
}

// character sorts a company: finance, young (no whole year of reports), loss
// (no profit to multiply), cyclical
// (losses in a quarter of its reports of three years, or yearly profits that
// differ fourfold), dividend (pays most of a steady profit) or general.
func (v view) character(industry string, year []Period, forward float64, payout float64, paidYears int) Character {
	last := total(year, func(p Period) *float64 { return p.Net })
	if isFinance(industry) {
		return Character{"finance", "金融業", "金融業的獲利受評價損益影響大，以股價淨值比為主"}
	}
	if year == nil {
		return Character{"young", "財報未滿一年", "財報還沒有連續四季，不能用盈餘估值，只看股價淨值比"}
	}
	if !(forward > 0) || !(last > 0) {
		return Character{"loss", "目前沒有獲利", "預估或近四季沒有獲利，本益比沒有意義，只看股價淨值比"}
	}
	losses, reports := 0, 0
	for i := len(v.periods) - 1; i >= 0 && reports < 12; i-- {
		if v.periods[i].Net == nil {
			continue
		}
		reports++
		if *v.periods[i].Net < 0 {
			losses++
		}
	}
	if reports >= 4 && losses*4 >= reports {
		return Character{"cyclical", "獲利不穩定", fmt.Sprintf("近 %d 次財報有 %d 次虧損，單看本益比容易誤判", reports, losses)}
	}
	low, high := math.Inf(1), 0.0
	years := 0
	for skip := 0; skip < 60; skip += 12 {
		n := total(v.year(skip), func(p Period) *float64 { return p.Net })
		if !finite(n) {
			break
		}
		years++
		low, high = math.Min(low, n), math.Max(high, n)
	}
	if years >= 3 && (low <= 0 || high > 4*low) {
		return Character{"cyclical", "獲利起伏大", fmt.Sprintf("近 %d 年的年度獲利高低相差超過四倍，單看本益比容易誤判", years)}
	}
	if payout >= 0.6 && paidYears >= 5 {
		return Character{"dividend", "穩定配息", fmt.Sprintf("連續 %d 年配息，配息率中位數 %.0f%%，加入殖利率一起看", paidYears, payout*100)}
	}
	return Character{"general", "一般", "獲利穩定，以本益比為主"}
}

var characterWeights = map[string][3]float64{ // price/earnings, price/book, yield
	"finance":  {0, 0.7, 0.3},
	"loss":     {0, 1, 0},
	"young":    {0, 1, 0},
	"cyclical": {0.4, 0.6, 0},
	"dividend": {0.6, 0, 0.4},
	"general":  {1, 0, 0},
}

// peMethod: the forward earnings times the stock's own forward multiples.
// Past weeks use the estimate possible then, never the earnings that came,
// and one of the same source: the consensus is multiplied by what the market
// paid for the consensus, the site's estimate by what it paid for that.
func peMethod(forward *Forward, site, consensus []float64, closeNow float64) Method {
	if forward == nil {
		return Method{Reason: "財報未滿一年，還不能推算未來四季的每股盈餘"}
	}
	m := Method{Base: &forward.EPS, Source: forward.Source}
	multiples := site
	if forward.Source == "consensus" {
		multiples = consensus
	}
	m.Weeks = len(multiples)
	if forward.EPS <= 0 {
		m.Reason = "預估沒有獲利，本益比沒有意義"
		return m
	}
	m.Current = ptr(closeNow / forward.EPS)
	if len(multiples) < minPoints {
		m.Reason = "可用的歷史本益比不到半年"
		return m
	}
	m.Multiples = cases(multiples)
	m.Rank = ptr(rank(multiples, *m.Current))
	m.Prices = m.Multiples.times(forward.EPS)
	return m
}

// rank is the share of values below v, those equal to it counted half.
func rank(values []float64, v float64) float64 {
	below := 0.0
	for _, x := range values {
		if x < v {
			below++
		} else if x == v {
			below += 0.5
		}
	}
	return below / float64(len(values))
}

func pbMethod(points []Point, closeNow float64) Method {
	var ratios []float64
	latest := math.NaN()
	for _, p := range points {
		if p.PB > 0 {
			ratios = append(ratios, p.PB)
			latest = book(p)
		}
	}
	m := Method{Base: ptr(latest), Weeks: len(ratios)}
	if len(ratios) < minPoints {
		m.Reason = "可用的歷史股價淨值比不到半年"
		return m
	}
	m.Current = ptr(closeNow / latest)
	m.Multiples = cases(ratios)
	m.Prices = m.Multiples.times(latest)
	return m
}

// yieldMethod: the dividend to expect over the range of yields the stock has
// traded at. Low is the price at the highest usual yield.
func yieldMethod(points []Point, dividend float64, paidYears int, closeNow float64) Method {
	m := Method{Base: ptr(dividend)}
	if paidYears < 3 {
		m.Reason = "沒有連續三年配發現金股利"
		return m
	}
	if !(dividend > 0) {
		m.Reason = "預估沒有股利可以計算"
		return m
	}
	var yields []float64
	for _, p := range points {
		if p.Yield > 0 {
			yields = append(yields, p.Yield/100)
		}
	}
	m.Weeks = len(yields)
	m.Current = ptr(dividend / closeNow)
	if len(yields) < minPoints {
		m.Reason = "可用的歷史殖利率不到半年"
		return m
	}
	m.Multiples = cases(yields)
	m.Prices = m.Multiples.divide(dividend)
	return m
}

// combine weighs the methods that gave prices; nil when none did.
func combine(methods []*Method, weights [3]float64) *Case {
	sum := 0.0
	for i, m := range methods {
		if m.Prices != nil {
			sum += weights[i]
		}
	}
	if sum == 0 {
		// The company's usual methods all lack data: what is left, evenly.
		for i, m := range methods {
			weights[i] = 0
			if m.Prices != nil {
				weights[i] = 1
				sum++
			}
		}
		if sum == 0 {
			return nil
		}
	}
	out := &Case{}
	for i, m := range methods {
		if m.Prices == nil {
			continue
		}
		m.Weight = weights[i] / sum
		out.Low += m.Prices.Low * m.Weight
		out.Mid += m.Prices.Mid * m.Weight
		out.High += m.Prices.High * m.Weight
	}
	return out
}
