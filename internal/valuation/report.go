package valuation

import (
	"fmt"
	"math"
)

// Report is the whole of a company's figures on a day.
type Report struct {
	Date      string      `json:"date"`
	PriceDate string      `json:"price_date"`
	Close     float64     `json:"close"`
	Earnings  *Earnings   `json:"earnings"`
	Revenue   []MonthLine `json:"revenue"`
	Estimate  *Estimate   `json:"estimate"`
	Trials    []Trial     `json:"trials"`
	// TrialError is the median of the trials' errors.
	TrialError *float64    `json:"trial_error"`
	Forward    *Forward    `json:"forward"`
	Surveys    []SurveyRow `json:"surveys"`
	Stale      bool        `json:"surveys_stale"`
	Character  *Character  `json:"character"`
	PE         Method      `json:"pe"`
	PB         Method      `json:"pb"`
	Yield      Method      `json:"yield"`
	Range      *Case       `json:"range"`
	// Position places the close: below, low (to mid), high (from mid), above.
	Position string      `json:"position,omitempty"`
	Bands    []BandPoint `json:"bands"`
	PEBands  []float64   `json:"pe_bands"`
	PBBands  []float64   `json:"pb_bands"`
	Version  string      `json:"version"`
}

// SurveyRow is one survey for the page.
type SurveyRow struct {
	ID       int64        `json:"id"`
	Date     string       `json:"date"`
	Kind     string       `json:"kind"`
	Analysts int          `json:"analysts"`
	Target   *float64     `json:"target"`
	Detail   SurveyDetail `json:"detail"`
}

var bandLevels = []float64{0.1, 0.25, 0.5, 0.75, 0.9}

// Build derives the report of day from what was public by then.
func Build(c *Company, day string) *Report {
	v := c.asOf(day)
	out := &Report{Date: day, Version: Version, Bands: []BandPoint{}, Surveys: []SurveyRow{}, Trials: []Trial{}, Revenue: v.revenueLines()}
	var points []Point
	from := weeksAgo(day, historyYears)
	for _, p := range c.Points {
		if p.Date > day {
			break
		}
		if p.Date >= from {
			points = append(points, p)
		}
	}
	for i := len(c.Surveys) - 1; i >= 0; i-- {
		if s := c.Surveys[i]; s.Date <= day {
			out.Surveys = append(out.Surveys, SurveyRow{s.ID, s.Date, s.Kind, s.Analysts, s.Target, s.Detail})
		}
	}
	year := v.year(0)
	out.Earnings = v.earnings(year)
	out.Estimate = v.estimate()
	if trials := v.trials(); trials != nil {
		out.Trials = trials
		errors := make([]float64, len(trials))
		for i, t := range trials {
			errors[i] = t.Error
		}
		out.TrialError = ptr(quantile(errors, 0.5))
	}
	consensusEPS, survey := v.consensus(year)
	if out.Estimate != nil {
		out.Forward = &Forward{EPS: out.Estimate.EPS, Source: "site"}
	}
	out.Stale = len(out.Surveys) > 0 && survey == nil
	if len(points) == 0 {
		reason := "這一天沒有收盤價"
		out.PE, out.PB, out.Yield = Method{Reason: reason}, Method{Reason: reason}, Method{Reason: reason}
		return out
	}
	last := points[len(points)-1]
	out.Close, out.PriceDate = last.Close, last.Date

	// Each week's estimate, which only changes when something is published.
	var site, consensus []float64
	var previous view
	var eps, median float64
	for i, p := range points {
		at := c.asOf(p.Date)
		if i == 0 || at.known != previous.known || len(at.periods) != len(previous.periods) || at.company.issued(p.Date) != previous.company.issued(previous.day) {
			eps = math.NaN()
			if e := at.estimate(); e != nil {
				eps = e.EPS
			}
		}
		median, _ = at.consensus(at.year(0))
		previous = at
		b := BandPoint{Date: p.Date, Close: p.Close, EPS: ptr(eps)}
		if p.PB > 0 {
			b.Book = ptr(book(p))
		}
		out.Bands = append(out.Bands, b)
		if pe := p.Close / eps; eps > 0 && pe <= maxPE {
			site = append(site, pe)
		}
		if pe := p.Close / median; median > 0 && pe <= maxPE {
			consensus = append(consensus, pe)
		}
	}
	if survey != nil && finite(consensusEPS) && out.Forward != nil {
		out.Forward.Consensus, out.Forward.Date, out.Forward.Analysts, out.Forward.Surveyed = &consensusEPS, survey.Date, survey.Analysts, len(consensus)
		if len(consensus) >= minSurveyed {
			out.Forward.EPS, out.Forward.Source = consensusEPS, "consensus"
		}
	}
	payout, paidYears := v.payout()
	out.PE = peMethod(out.Forward, site, consensus, last.Close)
	out.PB = pbMethod(points, last.Close)
	dividend := math.NaN()
	if out.Forward != nil && finite(payout) {
		dividend = out.Forward.EPS * math.Min(payout, 1)
	}
	out.Yield = yieldMethod(points, dividend, paidYears, last.Close)
	forward := math.NaN()
	if out.Forward != nil {
		forward = out.Forward.EPS
	}
	character := v.character(c.Industry, year, forward, payout, paidYears)
	out.Character = &character
	out.Range = combine([]*Method{&out.PE, &out.PB, &out.Yield}, characterWeights[character.ID])
	if r := out.Range; r != nil {
		switch {
		case last.Close < r.Low:
			out.Position = "below"
		case last.Close < r.Mid:
			out.Position = "low"
		case last.Close <= r.High:
			out.Position = "high"
		default:
			out.Position = "above"
		}
	}
	for _, level := range bandLevels {
		if len(site) >= minPoints {
			out.PEBands = append(out.PEBands, quantile(site, level))
		}
		if out.PB.Multiples != nil {
			var ratios []float64
			for _, p := range points {
				if p.PB > 0 {
					ratios = append(ratios, p.PB)
				}
			}
			out.PBBands = append(out.PBBands, quantile(ratios, level))
		}
	}
	return out
}

// Earnings is the points of the earnings per share worth knowing.
type Earnings struct {
	EPS        *float64     `json:"eps"` // the last twelve months
	EPSGrowth  *float64     `json:"eps_growth"`
	Return     *float64     `json:"return_on_equity"`
	Gross      *float64     `json:"gross_margin"`
	Operating  *float64     `json:"operating_margin"`
	NetMargin  *float64     `json:"net_margin"`
	OtherShare *float64     `json:"other_income_share"`
	CashShare  *float64     `json:"cash_conversion"`
	Debt       *float64     `json:"debt_ratio"`
	Growth3    *float64     `json:"revenue_growth_3m"`
	Payout     *float64     `json:"payout_ratio"`
	PaidYears  int          `json:"dividend_years"`
	Periods    []PeriodLine `json:"periods"`
	Years      []YearLine   `json:"years"`
	Notes      []string     `json:"notes"`
	Through    string       `json:"through"`
}

type PeriodLine struct {
	End       string   `json:"end"`
	Months    int      `json:"months"`
	EPS       *float64 `json:"eps"`
	Growth    *float64 `json:"growth"`
	Gross     *float64 `json:"gross_margin"`
	Operating *float64 `json:"operating_margin"`
	NetMargin *float64 `json:"net_margin"`
	Return    *float64 `json:"return_on_equity"`
}

type YearLine struct {
	Year     int      `json:"year"`
	EPS      *float64 `json:"eps"`
	Cash     *float64 `json:"cash_dividend"`
	Stock    *float64 `json:"stock_dividend"`
	Payout   *float64 `json:"payout"`
	Complete bool     `json:"complete"`
}

type MonthLine struct {
	Month   string   `json:"month"`
	Revenue float64  `json:"revenue"`
	Growth  *float64 `json:"growth"`
}

func growth(now, before float64) *float64 {
	if !(before > 0) {
		return nil // from a loss or nothing there is no rate
	}
	return ptr(now/before - 1)
}

func ratio(a, b *float64) *float64 {
	if a == nil || b == nil || *b <= 0 {
		return nil
	}
	return ptr(*a / *b)
}

func (v view) revenueLines() []MonthLine {
	out := []MonthLine{}
	for m := v.known - 59; m <= v.known && v.known > 0; m++ {
		revenue, ok := v.months[m]
		if !ok {
			continue
		}
		line := MonthLine{Month: fmt.Sprintf("%04d-%02d", m/12, m%12+1), Revenue: revenue}
		if before, ok := v.months[m-12]; ok {
			line.Growth = growth(revenue, before)
		}
		out = append(out, line)
	}
	return out
}

// yearEPS is a fiscal year's earnings per share, when all of it is reported.
func (v view) yearEPS(year int) (float64, bool) {
	sum, months := 0.0, 0
	for _, p := range v.periods {
		if monthIndex(p.End)/12 == year && p.EPS != nil {
			sum += *p.EPS
			months += p.Months
		}
	}
	return sum, months == 12
}

func (v view) dividends() map[int]Dividend {
	out := map[int]Dividend{}
	for _, d := range Dividends(v.declared) {
		out[d.Year] = d
	}
	return out
}

// payout is the median share of earnings paid in cash over the last five
// years with a declared dividend and a profit, and for how many years in a
// row, up to the last declared, cash was paid.
func (v view) payout() (float64, int) {
	if len(v.periods) == 0 {
		return math.NaN(), 0
	}
	dividends := v.dividends()
	latest := monthIndex(v.periods[len(v.periods)-1].End) / 12
	if !dividends[latest].Whole {
		latest--
	}
	if _, declared := dividends[latest]; !declared {
		latest-- // last year's dividend is declared in spring
	}
	paid := 0
	for y := latest; dividends[y].Cash > 0; y-- {
		paid++
	}
	var shares []float64
	for y := latest; y > latest-5; y-- {
		eps, whole := v.yearEPS(y)
		if d, declared := dividends[y]; declared && whole && eps > 0 {
			shares = append(shares, d.Cash/eps)
		}
	}
	return quantile(shares, 0.5), paid
}

func (v view) earnings(year []Period) *Earnings {
	if len(v.periods) == 0 {
		return nil
	}
	out := &Earnings{Notes: []string{}, Periods: []PeriodLine{}, Years: []YearLine{}, Through: v.periods[len(v.periods)-1].End}
	for i := max(0, len(v.periods)-20); i < len(v.periods); i++ {
		p := v.periods[i]
		line := PeriodLine{End: p.End, Months: p.Months, EPS: p.EPS, Gross: ratio(p.Gross, p.Revenue), Operating: ratio(p.Operating, p.Revenue), NetMargin: ratio(p.Net, p.Revenue)}
		for _, b := range v.periods[:i] {
			if monthIndex(b.End) == monthIndex(p.End)-12 && b.EPS != nil && p.EPS != nil {
				line.Growth = growth(*p.EPS, *b.EPS)
			}
		}
		// The return of the twelve months to that report.
		w := view{day: v.day, company: v.company, periods: v.periods[:i+1]}
		line.Return = w.returnOnEquity(w.year(0))
		out.Periods = append(out.Periods, line)
	}
	lastYear, dividends := monthIndex(out.Through)/12, v.dividends()
	for y := lastYear - 5; y <= lastYear; y++ {
		eps, whole := v.yearEPS(y)
		line := YearLine{Year: y, Complete: whole}
		if whole || y == lastYear {
			line.EPS = ptr(eps)
		}
		if d, declared := dividends[y]; declared {
			line.Cash, line.Stock = ptr(d.Cash), ptr(d.Stock)
			if whole && eps > 0 && d.Whole {
				line.Payout = ptr(d.Cash / eps)
			}
		}
		if line.EPS != nil || line.Cash != nil {
			out.Years = append(out.Years, line)
		}
	}
	payout, paid := v.payout()
	out.Payout, out.PaidYears = ptr(payout), paid
	out.Growth3 = v.recentGrowth()
	if year == nil {
		return out
	}
	sum := func(pick func(Period) *float64) *float64 { return ptr(total(year, pick)) }
	eps := sum(func(p Period) *float64 { return p.EPS })
	revenue := sum(func(p Period) *float64 { return p.Revenue })
	net := sum(func(p Period) *float64 { return p.Net })
	out.EPS = eps
	if before := total(v.year(12), func(p Period) *float64 { return p.EPS }); eps != nil && finite(before) {
		out.EPSGrowth = growth(*eps, before)
	}
	out.Return = v.returnOnEquity(year)
	out.Gross = ratio(sum(func(p Period) *float64 { return p.Gross }), revenue)
	out.Operating = ratio(sum(func(p Period) *float64 { return p.Operating }), revenue)
	out.NetMargin = ratio(net, revenue)
	preTax, operating := sum(func(p Period) *float64 { return p.PreTax }), sum(func(p Period) *float64 { return p.Operating })
	if preTax != nil && operating != nil && *preTax > 0 {
		out.OtherShare = ptr((*preTax - *operating) / *preTax)
	}
	if !isFinance(v.company.Industry) {
		out.CashShare = ratio(sum(func(p Period) *float64 { return p.OperatingCash }), net)
	}
	out.Debt = ratio(year[0].Liabilities, year[0].Assets)
	out.Notes = v.notes(out, year)
	return out
}

// returnOnEquity is twelve months' profit over the average of the equity at
// their start and end.
func (v view) returnOnEquity(year []Period) *float64 {
	if year == nil || year[0].Equity == nil {
		return nil
	}
	equity := *year[0].Equity
	if before := v.year(12); before != nil && before[0].Equity != nil {
		equity = (equity + *before[0].Equity) / 2
	}
	return ratio(ptr(total(year, func(p Period) *float64 { return p.Net })), &equity)
}

func (v view) recentGrowth() *float64 {
	recent, before := 0.0, 0.0
	for i := 0; i < 3; i++ {
		a, okA := v.months[v.known-i]
		b, okB := v.months[v.known-i-12]
		if !okA || !okB {
			return nil
		}
		recent, before = recent+a, before+b
	}
	return growth(recent, before)
}

// notes are the points a reader should not miss, in plain words.
func (v view) notes(e *Earnings, year []Period) []string {
	out := []string{}
	add := func(format string, args ...any) { out = append(out, fmt.Sprintf(format, args...)) }
	pct := func(v float64) string { return fmt.Sprintf("%.0f%%", v*100) }
	latest := year[0]
	name := "最新一季"
	if latest.Months == 6 {
		name = "最新半年"
	}
	if s := e.OtherShare; s != nil {
		switch {
		case *s >= 0.3:
			add("稅前淨利有 %s 來自業外，本業的獲利沒有每股盈餘看起來那麼高。", pct(*s))
		case *s <= -0.3:
			add("業外損失吃掉不少獲利，本業的獲利比每股盈餘看起來好。")
		}
	}
	if latest.PreTax != nil && latest.Operating != nil && *latest.PreTax > 0 {
		if s := (*latest.PreTax - *latest.Operating) / *latest.PreTax; s >= 0.5 && (e.OtherShare == nil || *e.OtherShare < 0.3) {
			add("%s的稅前淨利有 %s 來自業外，可能是一次性的收益。", name, pct(s))
		}
	}
	if s := e.CashShare; s != nil && e.EPS != nil && *e.EPS > 0 && *s < 0.5 {
		add("近四季營業活動收到的現金只有淨利的 %s，獲利還沒有完全變成現金。", pct(*s))
	}
	if n := len(e.Periods); n > 0 && e.Growth3 != nil {
		g := e.Periods[n-1].Growth
		if g != nil && *g > 0.1 && *e.Growth3 < -0.1 {
			add("%s每股盈餘比去年同期成長 %s，但近三個月營收年減 %s，成長可能放緩。", name, pct(*g), pct(-*e.Growth3))
		}
		if g != nil && *g < -0.1 && *e.Growth3 > 0.1 {
			add("%s每股盈餘比去年同期減少 %s，但近三個月營收年增 %s，營運可能好轉。", name, pct(-*g), pct(*e.Growth3))
		}
	}
	if n := len(e.Periods); n > 4 && latest.Months == 3 && e.Periods[n-1].Gross != nil && e.Periods[n-5].Gross != nil {
		if d := *e.Periods[n-1].Gross - *e.Periods[n-5].Gross; math.Abs(d) >= 0.05 {
			word := "上升"
			if d < 0 {
				word = "下降"
			}
			add("毛利率比去年同季%s %.1f 個百分點。", word, math.Abs(d)*100)
		}
	}
	if e.Debt != nil && *e.Debt >= 0.7 && !isFinance(v.company.Industry) {
		add("負債占資產 %s，財務槓桿偏高。", pct(*e.Debt))
	}
	if e.Payout != nil && *e.Payout > 1 {
		add("近年配息率中位數超過 100%%，配發的股利高於當年獲利。")
	}
	now, then := v.company.issued(latest.End), v.company.issued(year[len(year)-1].End)
	if now > 0 && then > 0 && math.Abs(now/then-1) > 0.1 {
		add("近四季的發行股數變動超過一成（增資、減資或面額變更），各季每股盈餘不能直接相加比較。")
	}
	return out
}
