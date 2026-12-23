// Package valuation derives what the stock page's 估值 and 估值圖表 show
// (user, 2026-12-22): the points of a company's earnings per share worth
// knowing, an estimate of its next twelve months, and the prices three
// methods give for it: price/earnings, price/book and dividend yield. It is
// arithmetic on published figures, not advice.
//
// Everything is as of a day: a figure counts from the day it was public.
package valuation

import (
	"math"
	"sort"
	"time"
)

// Period is one income statement: a quarter, or a half year for companies
// that report twice a year. Values are the period's own, in TWD; Net is what
// belongs to the parent's owners. OperatingCash is the period's share of the
// year-to-date cash flow statement.
type Period struct {
	End           string
	Months        int
	Visible       string
	EPS           *float64
	Revenue       *float64
	Gross         *float64
	Operating     *float64
	PreTax        *float64
	Tax           *float64
	AfterTax      *float64
	Net           *float64
	Equity        *float64
	Liabilities   *float64
	Assets        *float64
	OperatingCash *float64
}

// Month is one month's revenue. Index is year*12 + month-1.
type Month struct {
	Index   int
	Revenue float64
	Visible string
}

// Point is a week's last trading day: the close, the exchange's P/B and
// yield (percent), and the shares then issued.
type Point struct {
	Date   string
	Close  float64
	PB     float64
	Yield  float64
	Issued float64
}

// Dividend is what a company pays for one fiscal year, per share.
type Dividend struct {
	Year  int
	Cash  float64
	Stock float64
	Whole bool // every period of the year is declared
}

// Survey is one FactSet survey (internal/news.Consensus) as stored.
type Survey struct {
	ID       int64
	Date     string
	Kind     string
	Analysts int
	Target   *float64
	Detail   SurveyDetail
}

type SurveyDetail struct {
	TargetPrior *float64     `json:"target_prior"`
	TargetHigh  *float64     `json:"target_high"`
	TargetLow   *float64     `json:"target_low"`
	Ratings     []int        `json:"ratings"`
	EPS         []SurveyYear `json:"eps"`
	Revenue     []SurveyYear `json:"revenue"`
}

type SurveyYear struct {
	Year   int      `json:"year"`
	High   *float64 `json:"high"`
	Low    *float64 `json:"low"`
	Mean   *float64 `json:"mean"`
	Median *float64 `json:"median"`
	Prior  *float64 `json:"prior,omitempty"`
}

// Company is a stock's inputs, each list oldest first.
type Company struct {
	Symbol   string
	Industry string
	Periods  []Period
	Months   []Month
	Points   []Point
	Declared []Declaration
	Surveys  []Survey
	// Splits are the days a share began to stand for another part of the company.
	Splits []string
	// Issued is the latest issued share count, for a stock whose points have none.
	Issued float64
}

func finite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func value(v *float64) float64 {
	if v == nil {
		return math.NaN()
	}
	return *v
}

func ptr(v float64) *float64 {
	if !finite(v) {
		return nil
	}
	return &v
}

func clamp(v, low, high float64) float64 { return math.Max(low, math.Min(high, v)) }

// quantile interpolates between the sorted values; NaN without any.
func quantile(values []float64, p float64) float64 {
	sorted := make([]float64, 0, len(values))
	for _, v := range values {
		if finite(v) {
			sorted = append(sorted, v)
		}
	}
	if len(sorted) == 0 {
		return math.NaN()
	}
	sort.Float64s(sorted)
	at := p * float64(len(sorted)-1)
	low := int(at)
	high := min(low+1, len(sorted)-1)
	return sorted[low] + (sorted[high]-sorted[low])*(at-float64(low))
}

// monthIndex is the month a day lies in.
func monthIndex(day string) int {
	t, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return 0
	}
	return t.Year()*12 + int(t.Month()) - 1
}

// FilingDeadline is the day by which a period's report must be public: annual
// reports by March 31, the first three quarters by May 15, August 14 and
// November 14. A financial company has until May 30, August 31 and November
// 29: financial holding companies have two weeks more for the first and the
// third quarter, all of them until the end of August for the second.
func FilingDeadline(end string, finance bool) string {
	t, err := time.Parse(time.DateOnly, end)
	if err != nil {
		return ""
	}
	month, day, year := time.March, 31, t.Year()+1
	switch t.Month() {
	case time.March:
		month, day, year = time.May, 15, t.Year()
		if finance {
			day = 30
		}
	case time.June:
		month, day, year = time.August, 14, t.Year()
		if finance {
			day = 31
		}
	case time.September:
		month, day, year = time.November, 14, t.Year()
		if finance {
			day = 29
		}
	}
	return time.Date(year, month, day, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
}

// RevenueDeadline is the 10th of the month after, by which revenue is filed.
func RevenueDeadline(index int) string {
	return time.Date(index/12, time.Month(index%12+2), 10, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
}

// asOf is the part of the company that was public on day.
func (c *Company) asOf(day string) view {
	v := view{day: day, months: map[int]float64{}, company: c}
	for _, p := range c.Periods {
		if p.Visible <= day {
			v.periods = append(v.periods, p)
		}
	}
	for _, m := range c.Months {
		if m.Visible <= day {
			v.months[m.Index] = m.Revenue
			v.known = max(v.known, m.Index)
		}
	}
	for _, d := range c.Declared {
		if d.Date <= day {
			v.declared = append(v.declared, d)
		}
	}
	return v
}

type view struct {
	day     string
	company *Company
	periods []Period
	months  map[int]float64
	known   int
	// The dividends declared by day, oldest first.
	declared []Declaration
}

// year returns the periods that make up the twelve months ending skip months
// before the last public period, newest first; nil unless they are complete.
func (v view) year(skip int) []Period {
	n := len(v.periods)
	if n == 0 {
		return nil
	}
	end := monthIndex(v.periods[n-1].End) - skip
	var out []Period
	months := 0
	for i := n - 1; i >= 0 && months < 12; i-- {
		at := monthIndex(v.periods[i].End)
		if at > end {
			continue
		}
		if at != end-months {
			return nil
		}
		out = append(out, v.periods[i])
		months += v.periods[i].Months
	}
	if months != 12 {
		return nil
	}
	return out
}

func total(periods []Period, pick func(Period) *float64) float64 {
	sum := 0.0
	for _, p := range periods {
		sum += value(pick(p))
	}
	if len(periods) == 0 {
		return math.NaN()
	}
	return sum
}

// issued is the share count on day: the last point's up to then, or the
// company's present one.
func (c *Company) issued(day string) float64 {
	out := 0.0
	for _, p := range c.Points {
		if p.Date > day {
			break
		}
		if p.Issued > 0 {
			out = p.Issued
		}
	}
	if out == 0 {
		out = c.Issued
	}
	return out
}
