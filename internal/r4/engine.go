package r4

import "fmt"

// EvaluationStart is the first date with a published reading. Earlier rows
// only warm up the waves, averages and warning history.
const EvaluationStart = "2018-01-01"

// EngineVersion changes whenever a rule or a published field changes; stored
// readings of another version are recalculated.
const EngineVersion = "go-v17-r4-1"

type engine struct {
	rows    []Row
	c, lows []int64 // closes and intraday lows in cents
	waves   []waveDay
	events  []*waveEvent
	days    []dayFeature
	obs     []observation
	mothers map[string]*mother
}

// Result is the full calculation over a history.
type Result struct {
	rows    []Row
	days    []day // evaluation days, in date order
	notices []*Notice
	byDate  map[string]int

	// For the workbook: the engine state of every row.
	e        *engine
	crash    []crashDay
	families []*warningFamily
	states   []projected
}

// day is one evaluated trading day.
type day struct {
	index int
	date  string
	close float64
	state projected

	knownClosingLow, knownIntradayLow         *float64
	knownClosingLowDate, knownIntradayLowDate string

	crash    crashDay
	crashOn  tri
	score    *int
	factors  [4]tri // foreign futures, margin density, price, TPEx
	evidence Evidence
	note     string
}

// Compute runs every rule over a chronological history that starts on the
// first warm-up day (2010-01-04 for the accepted data set).
func Compute(rows []Row) (*Result, error) {
	if e := Validate(rows); e != nil {
		return nil, e
	}
	e := &engine{rows: rows, c: make([]int64, len(rows)), lows: make([]int64, len(rows))}
	for i, r := range rows {
		var err error
		if e.c[i], err = cents(r.Close); err != nil {
			return nil, err
		}
		if e.lows[i], err = cents(r.Low); err != nil {
			return nil, err
		}
	}
	e.waves, e.events = declineWaves(rows, e.c)
	risk, err := riskFeatures(rows, e.c)
	if err != nil {
		return nil, err
	}
	e.days = dayFeatures(rows, e.c)
	if e.obs, e.mothers, err = observe(rows, e.c, e.waves, e.days); err != nil {
		return nil, err
	}
	price, err := e.runSignals("price", e.earlyRebound)
	if err != nil {
		return nil, err
	}
	confirmed, err := e.runSignals("higher_low", e.higherLowConfirmed)
	if err != nil {
		return nil, err
	}
	reversals, err := e.runSignals("bare_h", e.bareHigherLow)
	if err != nil {
		return nil, err
	}
	rebreaks := e.rebreakWarnings(price, confirmed)
	holdDays, holds := e.holdClues()
	crash, families, err := crashWarnings(rows, e.c, e.waves, risk)
	if err != nil {
		return nil, err
	}
	notices := e.notices(reversals.notices, rebreaks, holds)
	states := e.project(notices)
	e.judge(notices)

	res := &Result{rows: rows, notices: notices, byDate: map[string]int{}, e: e, crash: crash, families: families, states: states}
	for i, r := range rows {
		if r.Date < EvaluationStart {
			continue
		}
		d := day{index: i, date: r.Date, close: r.Close, state: states[i], crash: crash[i], score: risk[i].score,
			factors: [4]tri{risk[i].fx, risk[i].margin, risk[i].price, risk[i].otc}, evidence: e.evidence(i), note: r.Note}
		d.crashOn = truth(crash[i].latched)
		if crash[i].unknown {
			d.crashOn = unknown
		}
		if j := e.obs[i].knownLowIndex; j >= 0 { // the low as known that day
			d.knownClosingLow, d.knownClosingLowDate = ptr(rows[j].Close), rows[j].Date
		}
		if j := holdDays[i].intradayLow; j >= 0 {
			d.knownIntradayLow, d.knownIntradayLowDate = ptr(rows[j].Low), rows[j].Date
		}
		res.byDate[r.Date] = len(res.days)
		res.days = append(res.days, d)
	}
	if len(res.days) == 0 {
		return nil, fmt.Errorf("沒有 %s 以後的交易日", EvaluationStart)
	}
	return res, nil
}

func diff(a, b *int64) *int64 {
	if a == nil || b == nil {
		return nil
	}
	return ptr(*a - *b)
}

func yi(v *int64) *float64 {
	if v == nil {
		return nil
	}
	return ptr(float64(*v) / 1e8)
}

// evidence collects the day's chip and price figures shown with the reading.
func (e *engine) evidence(i int) Evidence {
	r, f := e.rows[i], e.days[i]
	at := func(k int) Row {
		if k < 0 {
			return Row{}
		}
		return e.rows[k]
	}
	b5, b1, b6 := at(i-5), at(i-1), at(i-6)
	x := Evidence{Close: r.Close, OTCClose: r.OTC, CashTodayYi: yi(r.CashNTD), Cash5Yi: yi(f.cash5),
		GrossLongOI: r.LongOI, GrossShortOI: r.ShortOI, NetShortOI: diff(r.ShortOI, r.LongOI),
		ShortDelta5: f.shortDelta5, ShortDelta1: diff(r.ShortOI, b1.ShortOI),
		MarginYi: r.MarginYi, MarketCapYi: r.MarketCapYi, MarginDelta5Yi: f.marginDelta5Yi,
		MarginDensityReturn5: f.marginDensityReturn5}
	if i >= 19 {
		x.Cash20Yi = yi(cashSum(e.rows, i-19, i))
	}
	if i >= 5 {
		x.LongDelta5 = diff(r.LongOI, b5.LongOI)
		x.NetShortDelta5 = diff(diff(r.ShortOI, r.LongOI), diff(b5.ShortOI, b5.LongOI))
		x.ShortDelta5BaseDate = ptr(b5.Date)
	}
	x.ShortDelta5Change1 = diff(diff(r.ShortOI, b5.ShortOI), diff(b1.ShortOI, b6.ShortOI))
	if x.Cash5Yi != nil && x.NetShortDelta5 != nil {
		x.ChipConflict = ptr(*x.Cash5Yi < 0 && *x.NetShortDelta5 > 0)
	}
	return x
}
