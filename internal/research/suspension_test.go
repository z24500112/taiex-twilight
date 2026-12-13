package research

import (
	"strings"
	"testing"
	"time"
)

// suspendedSeries is 30 trading days, 5 calendar days of a suspension with
// no price rows, and 40 trading days after the stock resumed.
func suspendedSeries() []Bar {
	bars := []Bar{}
	day := time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 75; i++ {
		for day.Weekday() == time.Saturday || day.Weekday() == time.Sunday {
			day = day.AddDate(0, 0, 1)
		}
		date := day.Format("2006-01-02")
		day = day.AddDate(0, 0, 1)
		if i >= 30 && i < 35 {
			bars = append(bars, Bar{Key: date, Date: date, Symbol: "2330", Market: "twse", Kind: "stock", Gap: true, MissingPriceRow: true,
				Values: map[string]any{"suspended": true}})
			continue
		}
		bars = append(bars, testBar(date, 100+float64(i%7)))
	}
	return bars
}

func suspensionDefinition() Definition {
	d := DefaultDefinition()
	d.Commission, d.MinimumFee, d.Slippage = 0, 0, 0
	d.HoldDays = 1000
	d.Entry = Condition{Op: "gte", Left: Operand{Field: "boll_position"}, Right: Operand{Value: -1e9}}
	d.Exit = Condition{Op: "gt", Left: Operand{Field: "ma20_slope"}, Right: Operand{Value: 1e9}}
	return d
}

// runSuspension steps the backtest from bar from on, its warm-up behind it.
func runSuspension(p *Portfolio, d Definition, bars []Bar, from int) []Diagnostic {
	input := map[string]Input{"2330": {Daily: bars}}
	diagnostics := []Diagnostic{}
	for _, b := range bars[from:] {
		s := DailyStep(p, d, input, b.Date)
		diagnostics = append(diagnostics, s.Diagnostics...)
		if p.Failed {
			break
		}
	}
	return diagnostics
}

func codes(diagnostics []Diagnostic) map[string]int {
	out := map[string]int{}
	for _, d := range diagnostics {
		out[d.Code]++
	}
	return out
}

// Before research-v9 a stock whose conditions a suspension leaves without a
// value stops the backtest on the day it resumes.
func TestSuspensionStopsReleasedEngines(t *testing.T) {
	bars, d := suspendedSeries(), suspensionDefinition()
	Technical(bars, d)
	if bars[35].Values["boll_position"] != nil {
		t.Fatal("the resumed day should have no Bollinger position yet")
	}
	p := NewPortfolio(d)
	d.MaxPositions = 1
	p.Positions["9999"] = Position{Symbol: "9999", Shares: 1000, EntryPrice: 1, LastPrice: 1, Cost: 1000}
	// The other stock fills the one place, so 2330 is only judged, never bought.
	got := codes(runSuspension(&p, d, bars, 25))
	if !p.Failed || got["unknown_condition"] != 1 || p.Last != bars[35].Date {
		t.Fatal(p.Failed, p.Last, got)
	}
	if suspensionWindows(P2HornEngineVersion) || !suspensionWindows(SuspensionEngineVersion) || !suspensionWindows(EngineVersion) {
		t.Fatal("only research-v9 and later go on past a suspension")
	}
	if untradedDays(SuspensionEngineVersion) || !untradedDays(EngineVersion) {
		t.Fatal("only research-v10 goes on past a day without regular-session trades")
	}
}

// From research-v9 the stock is not entered while its window holds the
// suspension, and the backtest goes on: it enters once the conditions have
// values again.
func TestSuspensionSkipsEntries(t *testing.T) {
	bars, d := suspendedSeries(), suspensionDefinition()
	Technical(bars, d)
	p := NewPortfolio(d)
	p.SuspensionWindows = true
	got := runSuspension(&p, d, bars, 30)
	if p.Failed {
		t.Fatal("stopped at", p.Last, codes(got))
	}
	skipped := 0
	for _, g := range got {
		if g.Code == "suspension_entry" {
			skipped++
			if !strings.Contains(g.Message, "停牌") {
				t.Fatal(g)
			}
		}
	}
	if skipped == 0 || p.Positions["2330"].Shares == 0 && len(p.Pending) == 0 {
		t.Fatal("no skipped day, or never entered after the window", skipped, p.Positions, p.Pending)
	}
	// A gap that is not a suspension still stops the backtest.
	gapped := suspendedSeries()
	for i := 30; i < 35; i++ {
		gapped[i].Values = map[string]any{}
	}
	Technical(gapped, d)
	q := NewPortfolio(d)
	q.SuspensionWindows = true
	runSuspension(&q, d, gapped, 30)
	if !q.Failed {
		t.Fatal("a gap without a suspension went on")
	}
}

// A held stock whose exit condition the suspension leaves without a value is
// kept, and leaves by its stop loss.
func TestSuspensionKeepsHeldStocksToTheirStops(t *testing.T) {
	bars, d := suspendedSeries(), suspensionDefinition()
	d.StopLoss = .2
	bars[36].Close, bars[36].Low, bars[36].Values["close"] = 60, 59.5, 60.
	Technical(bars, d)
	p := NewPortfolio(d)
	p.SuspensionWindows = true
	p.Positions["2330"] = Position{Symbol: "2330", Shares: 1000, EntryPrice: 100, LastPrice: 100, Cost: 100000}
	input := map[string]Input{"2330": {Daily: bars}}
	resumed := DailyStep(&p, d, input, bars[35].Date)
	if p.Failed || codes(resumed.Diagnostics)["suspension_exit"] != 1 || len(p.Pending) != 0 {
		t.Fatal("the resumed day", p.Failed, resumed.Diagnostics, p.Pending)
	}
	dropped := DailyStep(&p, d, input, bars[36].Date)
	if p.Failed || !p.Pending["2330"].Sell || p.Pending["2330"].Reason != "收盤確認停損" {
		t.Fatal("the stop loss", p.Failed, dropped.Diagnostics, p.Pending)
	}
}

// A day without regular-session trades: a price row whose prices are 0 while
// odd lots traded. research-v9 stops on it; research-v10 does not trade that
// day, does not enter while the conditions' window holds it, and goes on.
func TestUntradedDays(t *testing.T) {
	series := func() []Bar {
		bars := suspendedSeries()
		for i := 30; i < 35; i++ {
			bars[i] = testBar(bars[i].Date, 100+float64(i%7))
		}
		b := &bars[32]
		b.Open, b.High, b.Low, b.Close, b.Volume, b.Gap = 0, 0, 0, 0, 450, true
		b.Values = map[string]any{"close": 0., "previous_volume": 10000000.}
		return bars
	}
	d := suspensionDefinition()
	stopped := series()
	Technical(stopped, d)
	p := NewPortfolio(d)
	p.SuspensionWindows = true
	got := codes(runSuspension(&p, d, stopped, 32))
	if !p.Failed || got["daily_gap"] != 1 || p.Last != stopped[32].Date {
		t.Fatal("research-v9", p.Failed, p.Last, got)
	}
	bars := series()
	Technical(bars, d)
	q := NewPortfolio(d)
	q.SuspensionWindows, q.UntradedDays = true, true
	diagnostics := runSuspension(&q, d, bars, 32)
	got = codes(diagnostics)
	if q.Failed || got["untraded_day"] != 1 || got["suspension_entry"] == 0 {
		t.Fatal("research-v10", q.Failed, q.Last, got)
	}
	for _, g := range diagnostics {
		if g.Code == "suspension_entry" && !strings.Contains(g.Message, "無成交") {
			t.Fatal(g)
		}
	}
	if q.Positions["2330"].Shares == 0 && len(q.Pending) == 0 {
		t.Fatal("never entered after the window")
	}
}

// A stock's bars begin at its listing when the first is within a week of its
// listing date; a stock listed long before the range begins at its warm-up.
func TestListedAt(t *testing.T) {
	bars := []Bar{testBar("2022-08-25", 20), testBar("2022-08-26", 20)}
	if !listedAt("2022-08-25", bars) || !listedAt("2022-08-22", bars) {
		t.Fatal("listed at its first bar")
	}
	if listedAt("1997-04-16", bars) || listedAt("", bars) || listedAt("2022-08-26", bars) || listedAt("2022-08-25", nil) {
		t.Fatal("not listed at its first bar")
	}
	if newListings(CorporateEngineVersion) || !newListings(EngineVersion) || !corporateActions(EngineVersion) || !untradedDays(EngineVersion) {
		t.Fatal("research-v12 adds new listings to research-v11's rules")
	}
	p := NewPortfolio(DefaultDefinition())
	b := testBar("2022-08-25", 20)
	b.Values = map[string]any{listingWindowMark: true}
	if g := p.window(b, "entry", "計算範圍不足，當天不進場"); g.Code != "listing_entry" || g.Message != "上市後計算範圍不足，當天不進場" {
		t.Fatal(g)
	}
	p.UntradedDays = true
	if g := p.window(testBar("2022-08-25", 20), "exit", "x"); g.Code != "suspension_exit" || g.Message != "停牌或一般交易時段無成交後x" {
		t.Fatal(g)
	}
}
