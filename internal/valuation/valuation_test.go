package valuation

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"testing"
	"time"
)

// made is a made-up company: quarters from 2021, revenue and margins by the
// functions given, a close every Friday.
type made struct {
	months   int // of a period
	from     int
	to       string
	revenue  func(month int) float64
	margin   float64
	other    func(end string) float64
	industry string
	noProfit bool // the reports have no operating profit
	pb       float64
	cash     float64 // a year's dividend per share, 0 for none
}

const shares = 100e6

func (m made) company() *Company {
	c := &Company{Symbol: "9999", Industry: m.industry, Issued: shares}
	last := monthIndex(m.to)
	for i := m.from * 12; i <= last+2; i++ {
		c.Months = append(c.Months, Month{i, m.revenue(i), RevenueDeadline(i)})
	}
	for end := m.from*12 + m.months - 1; end <= last; end += m.months {
		revenue := 0.0
		for i := end - m.months + 1; i <= end; i++ {
			revenue += m.revenue(i)
		}
		day := periodEnd(end)
		operating := revenue * m.margin
		preTax := operating
		if m.other != nil {
			preTax += m.other(day)
		}
		tax := math.Max(0, preTax*0.2)
		net := preTax - tax
		p := Period{End: day, Months: m.months, Visible: FilingDeadline(day, false), EPS: ptr(net / shares), Revenue: ptr(revenue), Gross: ptr(revenue * 0.4), Operating: ptr(operating),
			PreTax: ptr(preTax), Tax: ptr(tax), AfterTax: ptr(net), Net: ptr(net), Equity: ptr(2e9), Liabilities: ptr(1e9), Assets: ptr(3e9), OperatingCash: ptr(net)}
		if m.noProfit {
			p.Operating, p.Gross = nil, nil
		}
		c.Periods = append(c.Periods, p)
	}
	for day := time.Date(m.from, 3, 6, 0, 0, 0, 0, time.UTC); day.Format(time.DateOnly) <= "2026-12-21"; day = day.AddDate(0, 0, 7) {
		c.Points = append(c.Points, Point{Date: day.Format(time.DateOnly), Close: 50 + 10*math.Sin(float64(day.YearDay())/58), PB: m.pb, Yield: 100 * m.cash / 50, Issued: shares})
	}
	if m.cash > 0 {
		for year := m.from; year <= 2025; year++ {
			c.Declared = append(c.Declared, Declaration{fmt.Sprintf("%d年", year-1911), m.cash, 0, fmt.Sprintf("%d-06-15", year+1)})
		}
	}
	return c
}

func steady(month int) float64 { return 100e6 }

func near(t *testing.T, name string, got *float64, want float64) {
	t.Helper()
	if got == nil || math.Abs(*got-want) > math.Abs(want)*1e-6+1e-9 {
		t.Errorf("%s = %v, want %v", name, value(got), want)
	}
}

// A company whose months never change is estimated to earn the same again,
// and every past estimate was right.
func TestSteadyCompany(t *testing.T) {
	c := made{months: 3, from: 2020, to: "2026-09-30", revenue: steady, margin: 0.2, pb: 2.5, cash: 1.5}.company()
	r := Build(c, "2026-12-21")
	// A month is 100 million, a fifth of it profit, less a fifth of tax.
	eps := 1200e6 * 0.2 * 0.8 / shares
	near(t, "eps", r.Earnings.EPS, eps)
	near(t, "estimate", &r.Estimate.EPS, eps)
	near(t, "trial error", r.TrialError, 0)
	near(t, "payout", r.Earnings.Payout, 1.5/eps)
	if r.Estimate.Method != MethodRevenue || r.Estimate.KnownMonths != 2 || len(r.Estimate.Periods) != 4 || r.Estimate.Periods[0].End != "2026-12-31" || r.Estimate.Periods[3].End != "2027-09-30" {
		t.Errorf("%+v", r.Estimate)
	}
	if len(r.Trials) != 12 || r.Forward.Source != "site" || r.Earnings.PaidYears != 6 {
		t.Error(len(r.Trials), r.Forward, r.Earnings.PaidYears)
	}
	// A steady payer: price/earnings and yield, in the stated shares.
	if r.Character.ID != "dividend" || r.PE.Weight != 0.6 || r.Yield.Weight != 0.4 || r.PB.Weight != 0 {
		t.Error(r.Character, r.PE.Weight, r.PB.Weight, r.Yield.Weight)
	}
	near(t, "range", &r.Range.Mid, 0.6*r.PE.Prices.Mid+0.4*r.Yield.Prices.Mid)
	near(t, "price/book", &r.PB.Prices.Mid, r.Close)
	for _, m := range []Method{r.PE, r.PB, r.Yield} {
		if m.Prices == nil || !(m.Prices.Low <= m.Prices.Mid && m.Prices.Mid <= m.Prices.High) {
			t.Errorf("%+v", m)
		}
	}
	if len(r.PEBands) != 5 || len(r.PBBands) != 5 || len(r.Bands) == 0 || r.Bands[len(r.Bands)-1].Date > "2026-12-21" {
		t.Error(r.PEBands, r.PBBands, len(r.Bands))
	}
}

// Nothing of a report, a month's revenue, a survey or a dividend counts
// before the day it was public.
func TestNothingFromLater(t *testing.T) {
	day := "2025-05-14" // a day before the first quarter's deadline
	m := made{months: 3, from: 2020, to: "2026-09-30", revenue: func(i int) float64 { return 100e6 * (1 + float64(i-2020*12)/60) }, margin: 0.2, pb: 2.5, cash: 1.5}
	whole := m.company()
	median := 3.0
	whole.Surveys = []Survey{{ID: 1, Date: "2025-05-15", Kind: "eps", Analysts: 9, Detail: SurveyDetail{EPS: []SurveyYear{{Year: 2025, Median: &median}, {Year: 2026, Median: &median}}}}}
	cut := *whole
	cut.Surveys, cut.Periods, cut.Months, cut.Points, cut.Declared = nil, nil, nil, nil, nil
	for _, p := range whole.Periods {
		if p.Visible <= day {
			cut.Periods = append(cut.Periods, p)
		}
	}
	for _, x := range whole.Months {
		if x.Visible <= day {
			cut.Months = append(cut.Months, x)
		}
	}
	for _, x := range whole.Points {
		if x.Date <= day {
			cut.Points = append(cut.Points, x)
		}
	}
	for _, x := range whole.Declared {
		if x.Date <= day {
			cut.Declared = append(cut.Declared, x)
		}
	}
	got, want := Build(whole, day), Build(&cut, day)
	if a, b := fmt.Sprintf("%+v", flat(got)), fmt.Sprintf("%+v", flat(want)); a != b {
		t.Errorf("with later data %s\nwithout %s", a, b)
	}
	if got.Earnings.Through != "2024-12-31" || got.Forward.Consensus != nil || len(got.Surveys) != 0 {
		t.Error(got.Earnings.Through, got.Forward, len(got.Surveys))
	}
	if next := Build(whole, "2025-05-15"); next.Earnings.Through != "2025-03-31" || next.Forward.Consensus == nil {
		t.Error(next.Earnings.Through, next.Forward)
	}
}

func flat(r *Report) []any {
	out := []any{r.Close, r.PriceDate, *r.Estimate, *r.Range, *r.PE.Prices, *r.PB.Prices, *r.Yield.Prices, r.Trials, len(r.Bands), r.PEBands, r.Position, r.Character.ID, r.Earnings.Notes}
	for i := range out {
		if e, ok := out[i].(Estimate); ok {
			out[i] = []any{e.EPS, e.Net, *e.Growth, *e.Margin, e.KnownMonths, e.Periods}
		}
	}
	return out
}

func TestCompaniesOfOtherKinds(t *testing.T) {
	day := "2026-12-21"
	// A financial company: no operating profit, price/book first.
	r := Build(made{months: 3, from: 2020, to: "2026-09-30", revenue: steady, margin: 0.2, noProfit: true, industry: "金融保險業", pb: 1.2, cash: 1}.company(), day)
	if r.Character.ID != "finance" || r.Estimate.Method != MethodUnchanged || r.Estimate.Reason == "" || r.PB.Weight != 0.7 || r.PE.Weight != 0 || r.Earnings.OtherShare != nil {
		t.Errorf("%+v %+v %v", r.Character, r.Estimate, r.PB.Weight)
	}
	// Losses: no price/earnings, and only the book value counts.
	r = Build(made{months: 3, from: 2020, to: "2026-09-30", revenue: steady, margin: -0.1, pb: 1.5}.company(), day)
	if r.Character.ID != "loss" || r.PE.Prices != nil || r.PE.Reason == "" || r.Yield.Prices != nil || r.PB.Weight != 1 || r.Range == nil {
		t.Errorf("%+v %+v", r.Character, r.PE)
	}
	// Half-yearly reports are two periods a year.
	r = Build(made{months: 6, from: 2020, to: "2026-06-30", revenue: steady, margin: 0.2, pb: 2}.company(), day)
	near(t, "half-yearly eps", r.Earnings.EPS, 1.92)
	near(t, "half-yearly estimate", &r.Estimate.EPS, 1.92)
	if len(r.Estimate.Periods) != 2 || r.Estimate.Periods[1].End != "2027-06-30" {
		t.Error(r.Estimate.Periods)
	}
	// Three quarters are no year: no estimate and no price from earnings.
	young := made{months: 3, from: 2026, to: "2026-09-30", revenue: steady, margin: 0.2, pb: 2}.company()
	r = Build(young, day)
	if r.Estimate != nil || r.PE.Prices != nil || r.PE.Reason == "" || r.Range == nil || r.Character.ID != "young" || r.PB.Weight != 1 || r.Earnings == nil || r.Earnings.EPS != nil {
		t.Errorf("%+v %+v", r.Estimate, r.PE)
	}
	// Nothing at all.
	if r = Build(&Company{Symbol: "1"}, day); r.Earnings != nil || r.Range != nil || r.PB.Reason == "" {
		t.Errorf("%+v", r)
	}
}

// One sale of an asset shows in the notes and does not repeat in the estimate.
func TestOneOffIncome(t *testing.T) {
	m := made{months: 3, from: 2020, to: "2026-09-30", revenue: steady, margin: 0.2, pb: 2, other: func(end string) float64 {
		if end == "2026-09-30" {
			return 400e6
		}
		return 0
	}}
	r := Build(m.company(), "2026-12-21")
	near(t, "eps", r.Earnings.EPS, 1.92+3.2)
	// Three quarters of the estimate are without it, one quarter as it was.
	near(t, "estimate", &r.Estimate.EPS, 1.92*0.75+(1.92+3.2)*0.25)
	if len(r.Earnings.Notes) == 0 || !strings.Contains(r.Earnings.Notes[0], "業外") {
		t.Error(r.Earnings.Notes)
	}
}

func TestConsensus(t *testing.T) {
	c := made{months: 3, from: 2020, to: "2026-09-30", revenue: steady, margin: 0.2, pb: 2}.company()
	a, b, d := 3.0, 4.0, 5.0
	detail := SurveyDetail{EPS: []SurveyYear{{Year: 2025, Median: &a}, {Year: 2026, Median: &a}, {Year: 2027, Median: &b}, {Year: 2028, Median: &d}}}
	c.Surveys = []Survey{{ID: 1, Date: "2026-11-02", Kind: "eps", Analysts: 5, Detail: detail}, {ID: 2, Date: "2026-12-01", Kind: "eps", Analysts: 1, Detail: detail}}
	r := Build(c, "2026-12-21")
	// The rest of 2026 is the year less three reported quarters; three
	// quarters of 2027 complete the twelve months. One analyst is no survey.
	near(t, "consensus", r.Forward.Consensus, 3-1.92*0.75+4*0.75)
	if r.Forward.Date != "2026-11-02" || r.Forward.Analysts != 5 || r.Stale || len(r.Surveys) != 2 || r.Surveys[0].ID != 2 {
		t.Errorf("%+v", r.Forward)
	}
	// Seven weeks of surveys are no history to take multiples from.
	if r.Forward.Source != "site" || r.PE.Source != "site" || r.Forward.EPS != r.Estimate.EPS || r.Forward.Surveyed != 7 {
		t.Errorf("%+v %s", r.Forward, r.PE.Source)
	}
	// After more than a year of them, the consensus is multiplied by what the
	// market paid for the consensus, not for the site's lower estimate.
	for i, day := range []string{"2025-05-20", "2025-08-15", "2025-11-14", "2026-02-10", "2026-05-08", "2026-08-05"} {
		c.Surveys = append(c.Surveys, Survey{ID: int64(10 + i), Date: day, Kind: "eps", Analysts: 5, Detail: detail})
	}
	sort.Slice(c.Surveys, func(i, j int) bool { return c.Surveys[i].Date < c.Surveys[j].Date })
	r = Build(c, "2026-12-21")
	near(t, "consensus used", &r.Forward.EPS, 3-1.92*0.75+4*0.75)
	if r.Forward.Source != "consensus" || r.PE.Source != "consensus" || r.PE.Weeks != r.Forward.Surveyed || r.PE.Weeks < minSurveyed || r.PE.Multiples.Mid > 25 {
		t.Errorf("%+v %+v", r.Forward, r.PE.Multiples)
	}
	// After 90 days it is stale and the site's own takes over.
	if r = Build(c, "2027-03-20"); !r.Stale || r.Forward.Source != "site" || r.Forward.Consensus != nil {
		t.Errorf("%+v", r.Forward)
	}
}

func TestPeriods(t *testing.T) {
	line := func(end string, value float64) Statement {
		return Statement{end, "Revenue", FilingDeadline(end, false), value}
	}
	months := func(ends ...string) (out []int) {
		var rows []Statement
		for _, end := range ends {
			rows = append(rows, line(end, 1))
		}
		for _, p := range Periods(rows, nil, nil) {
			out = append(out, p.Months)
		}
		return
	}
	for _, c := range []struct {
		ends []string
		want string
	}{
		{[]string{"2024-03-31", "2024-06-30", "2024-09-30", "2024-12-31", "2025-03-31"}, "[3 3 3 3 3]"},
		{[]string{"2024-06-30", "2024-12-31", "2025-06-30"}, "[6 6 6]"},
		{[]string{"2023-12-31", "2024-06-30", "2024-09-30"}, "[6 3]"}, // the first could be a quarter or a year
	} {
		if got := fmt.Sprint(months(c.ends...)); got != c.want {
			t.Error(c.ends, got, c.want)
		}
	}
	// The cash flow statement is year to date.
	flow := func(end string, v float64) Statement { return Statement{end, cashTypes[0], FilingDeadline(end, false), v} }
	p := Periods([]Statement{line("2024-03-31", 1), line("2024-06-30", 1)}, nil, []Statement{flow("2024-03-31", 5), flow("2024-06-30", 12)})
	near(t, "first quarter", p[0].OperatingCash, 5)
	near(t, "second quarter", p[1].OperatingCash, 7)
}

func TestDates(t *testing.T) {
	for end, want := range map[string]string{"2026-03-31": "2026-05-15", "2026-06-30": "2026-08-14", "2026-09-30": "2026-11-14", "2025-12-31": "2026-03-31"} {
		if got := FilingDeadline(end, false); got != want {
			t.Error(end, got)
		}
	}
	if got := RevenueDeadline(2026*12 + 11); got != "2027-01-10" {
		t.Error(got)
	}
	if got := periodEnd(2026*12 + 11); got != "2026-12-31" {
		t.Error(got)
	}
}

func TestDividends(t *testing.T) {
	got := Dividends([]Declaration{{"113年第3季", 4.5, 0, ""}, {"113年第4季", 4.5, 0, ""}, {"114年第1季", 5, 0, ""}, {"112年", 2, 0.5, ""}, {"114年前半年度", 1, 0, ""}, {"不適用", 9, 0, ""}})
	if s := fmt.Sprint(got); s != "[{2023 2 0.5 true} {2024 9 0 true} {2025 6 0 false}]" {
		t.Error(s)
	}
}

func TestFilingDeadline(t *testing.T) {
	for _, c := range []struct {
		end              string
		company, finance string
	}{{"2025-03-31", "2025-05-15", "2025-05-30"}, {"2025-06-30", "2025-08-14", "2025-08-31"}, {"2025-09-30", "2025-11-14", "2025-11-29"}, {"2025-12-31", "2026-03-31", "2026-03-31"}, {"", "", ""}} {
		if a, b := FilingDeadline(c.end, false), FilingDeadline(c.end, true); a != c.company || b != c.finance {
			t.Error(c.end, a, b)
		}
	}
	if d := RevenueDeadline(2025*12 + 11); d != "2026-01-10" {
		t.Error(d)
	}
}
