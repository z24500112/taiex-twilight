package valuation

import (
	"math"
	"time"
)

// The site's own estimate (version 1) of the twelve months after the last
// public report. Revenue: the months already published, and for the others
// last year's month times one plus the last three months' growth over the
// year before, fading to none over twelve months. The operating margin is the
// last four quarters', three tenths of it the latest quarter's. Other income
// is the median of the last two years' quarters, so that one sale of an asset
// does not repeat. A quarter of the result is the last four quarters' profit
// as it was.
//
// The numbers were chosen on the whole listed and OTC market's reports of
// 2022-2023 (the least median error of 324 settings) and checked on
// 2024-2025, where the median error of twelve months' profit is 34.5%
// against 37.0% for "the same as the last four quarters"; for the most
// profitable tenth of companies 20.8% against 22.6%. Profits are hard to
// foretell: the page shows each stock's own past errors.
const (
	Version        = "1"
	growthLow      = -0.5
	growthHigh     = 0.6
	latestMargin   = 0.3
	unchangedShare = 0.25
)

// Estimate methods, as Estimate.Method names them.
const (
	MethodRevenue   = "revenue"   // as above
	MethodUnchanged = "unchanged" // the last four quarters again
)

// Estimate is the twelve months after the last public report.
type Estimate struct {
	Method string  `json:"method"`
	Reason string  `json:"reason,omitempty"`
	EPS    float64 `json:"eps"`
	Net    float64 `json:"net"`
	// Of the revenue method: the growth used, the operating margin, other
	// income a year, the tax rate and how many of the months were known.
	Growth      *float64         `json:"growth,omitempty"`
	Margin      *float64         `json:"margin,omitempty"`
	Other       *float64         `json:"other,omitempty"`
	TaxRate     *float64         `json:"tax_rate,omitempty"`
	KnownMonths int              `json:"known_months"`
	Revenue     *float64         `json:"revenue,omitempty"`
	Periods     []EstimatePeriod `json:"periods"`
	After       string           `json:"after"`
}

type EstimatePeriod struct {
	End string  `json:"end"`
	EPS float64 `json:"eps"`
}

func periodEnd(index int) string {
	return time.Date(index/12, time.Month(index%12+2), 0, 0, 0, 0, 0, time.UTC).Format(time.DateOnly)
}

// shareBasis is how many shares the reported earnings per share divide by,
// relative to the shares issued: treasury shares and preferred dividends make
// it differ from one. The median of the last four quarters' reports.
func (v view) shareBasis(year []Period) float64 {
	var ratios []float64
	for _, p := range year {
		issued := v.company.issued(p.End)
		if p.EPS == nil || p.Net == nil || math.Abs(*p.EPS) < 0.1 || issued <= 0 {
			continue
		}
		if r := *p.Net / *p.EPS / issued; r > 0.5 && r < 1.5 {
			ratios = append(ratios, r)
		}
	}
	if len(ratios) == 0 {
		return 1
	}
	return quantile(ratios, 0.5)
}

// estimate is nil when the last twelve months are not all reported or the
// share count is unknown.
func (v view) estimate() *Estimate {
	year := v.year(0)
	issued := v.company.issued(v.day)
	last := total(year, func(p Period) *float64 { return p.Net })
	if year == nil || !finite(last) || issued <= 0 {
		return nil
	}
	shares := issued * v.shareBasis(year)
	end := monthIndex(year[0].End)
	length := year[0].Months
	out := &Estimate{Method: MethodUnchanged, After: year[0].End}
	// The last year's own periods, oldest first, repeated. A company that
	// changed from half-yearly to quarterly reports has periods of both
	// lengths: its coming year is one period.
	unchanged := make([]float64, 0, len(year))
	for i := len(year) - 1; i >= 0; i-- {
		unchanged = append(unchanged, value(year[i].Net))
		if year[i].Months != length {
			length, unchanged = 12, []float64{last}
			break
		}
	}
	nets, reason := v.revenueEstimate(year, end, length, out)
	if nets == nil {
		out.Reason = reason
		nets = unchanged
	} else {
		out.Method = MethodRevenue
		for i := range nets {
			nets[i] = nets[i]*(1-unchangedShare) + unchanged[i]*unchangedShare
		}
	}
	for i, net := range nets {
		out.Net += net
		out.Periods = append(out.Periods, EstimatePeriod{periodEnd(end + (i+1)*length), net / shares})
	}
	out.EPS = out.Net / shares
	return out
}

// revenueEstimate is each coming period's profit by the revenue method, or
// why it cannot be used.
func (v view) revenueEstimate(year []Period, end, length int, out *Estimate) ([]float64, string) {
	revenue := total(year, func(p Period) *float64 { return p.Revenue })
	operating := total(year, func(p Period) *float64 { return p.Operating })
	if !finite(revenue) || !finite(operating) || revenue <= 0 || value(year[0].Revenue) <= 0 {
		return nil, "財報沒有營業利益（例如金融業）"
	}
	recent, before := 0.0, 0.0
	for i := 0; i < 3; i++ {
		a, okA := v.months[v.known-i]
		b, okB := v.months[v.known-i-12]
		if !okA || !okB {
			return nil, "缺少近三個月或去年同期的月營收"
		}
		recent += a
		before += b
	}
	if before <= 0 || v.known < end-2 {
		return nil, "近三個月的月營收無法比較"
	}
	growth := clamp(recent/before-1, growthLow, growthHigh)
	var others []float64 // a month's, as periods differ in length
	for i, months := len(v.periods)-1, 0; i >= 0 && months < 24; i-- {
		p := v.periods[i]
		if p.PreTax != nil && p.Operating != nil {
			others = append(others, (*p.PreTax-*p.Operating)/float64(p.Months))
		}
		months += p.Months
	}
	other := quantile(others, 0.5)
	if !finite(other) {
		other = 0
	}
	preTax := total(year, func(p Period) *float64 { return p.PreTax })
	tax := 0.2
	if t := total(year, func(p Period) *float64 { return p.Tax }); preTax > 0 && finite(t) {
		tax = clamp(t/preTax, 0, 0.35)
	}
	parent := 1.0
	net, after := total(year, func(p Period) *float64 { return p.Net }), total(year, func(p Period) *float64 { return p.AfterTax })
	if net > 0 && after > 0 {
		parent = clamp(net/after, 0.3, 1.1)
	}
	margin := operating/revenue*(1-latestMargin) + *year[0].Operating / *year[0].Revenue * latestMargin
	nets := make([]float64, 0, 12/length)
	sum := 0.0
	for start := end + 1; start <= end+12; start += length {
		period := 0.0
		for m := start; m < start+length; m++ {
			if actual, ok := v.months[m]; ok && m <= v.known {
				period += actual
				out.KnownMonths++
				continue
			}
			base, ok := v.months[m-12]
			if !ok {
				return nil, "缺少去年同期的月營收"
			}
			period += base * (1 + growth*math.Max(0, 1-float64(m-v.known)/12))
		}
		sum += period
		profit := period*margin + other*float64(length)
		if profit > 0 {
			profit *= 1 - tax
		}
		nets = append(nets, profit*parent)
	}
	yearly := other * 12
	out.Growth, out.Margin, out.Other, out.TaxRate, out.Revenue = ptr(growth), ptr(margin), ptr(yearly), ptr(tax), ptr(sum)
	return nets, ""
}

// Trial is a past estimate beside what the company then earned, per share of
// that day.
type Trial struct {
	Date     string  `json:"date"`
	After    string  `json:"after"`
	Estimate float64 `json:"estimate"`
	Actual   float64 `json:"actual"`
	Error    float64 `json:"error"`
}

// trials are the estimates made on the day each past report became public,
// for which the following twelve months are reported by v's day, newest last.
func (v view) trials() []Trial {
	var out []Trial
	for i := range v.periods {
		at := v.company.asOf(v.periods[i].Visible)
		e := at.estimate()
		if e == nil || e.After != v.periods[i].End {
			continue
		}
		actual, months := 0.0, 0
		for _, p := range v.periods[i+1:] {
			if monthIndex(p.End) == monthIndex(e.After)+months+p.Months && months < 12 {
				actual += value(p.Net)
				months += p.Months
			}
		}
		if months != 12 || !finite(actual) || e.Net == 0 {
			continue
		}
		perShare := e.EPS / e.Net
		miss := math.Abs(e.Net-actual) / math.Abs(actual)
		if actual <= 0 && e.Net > 0 {
			miss = math.Max(1, miss)
		}
		out = append(out, Trial{at.day, e.After, e.EPS, actual * perShare, miss})
	}
	if len(out) > 12 {
		out = out[len(out)-12:]
	}
	return out
}
