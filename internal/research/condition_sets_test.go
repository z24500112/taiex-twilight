package research

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// setBars are a stock's bars on n trading days from 2026-03-02, closing at
// close, its symbol set.
func setBars(symbol string, n int, close func(i int) float64) []Bar {
	bars := []Bar{}
	day := time.Date(2026, 3, 2, 0, 0, 0, 0, time.UTC)
	for i := 0; i < n; i++ {
		for day.Weekday() == time.Saturday || day.Weekday() == time.Sunday {
			day = day.AddDate(0, 0, 1)
		}
		b := testBar(day.Format("2006-01-02"), close(i))
		b.Symbol = symbol
		bars = append(bars, b)
		day = day.AddDate(0, 0, 1)
	}
	return bars
}

func closeAbove(v float64) Condition {
	return Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: v}}
}
func closeBelow(v float64) Condition {
	return Condition{Op: "lt", Left: Operand{Field: "close"}, Right: Operand{Value: v}}
}

// setDefinition: no fees, one stock at a time, the strategy's own exit never
// holds and it holds 1000 days unless a set says otherwise.
func setDefinition(sets ...ConditionSet) Definition {
	d := DefaultDefinition()
	d.Commission, d.MinimumFee, d.Slippage = 0, 0, 0
	d.HoldDays, d.MaxPositions, d.Allocation = 1000, 1, 1
	d.Sort = Operand{Field: "close"}
	d.Sets = sets
	d.Normalize()
	return d
}

// stepAll steps the backtest over the stocks' days, returning its trades.
func stepAll(p *Portfolio, d Definition, inputs map[string]Input, days []Bar) []Trade {
	trades := []Trade{}
	for _, b := range days {
		s := DailyStep(p, d, inputs, b.Date)
		trades = append(trades, s.Trades...)
		if p.Failed {
			break
		}
	}
	return trades
}

func intPtr(n int) *int           { return &n }
func floatPtr(v float64) *float64 { return &v }

// A stock whose first set does not hold but whose second does enters by the
// second, and leaves by the second's exit and hold days, not the first's.
func TestASecondSetEntersAndExitsByItsOwn(t *testing.T) {
	d := setDefinition(
		ConditionSet{Name: "突破", Entry: closeAbove(1e9), Exit: closeAbove(0)},
		ConditionSet{Name: "回檔", Entry: closeAbove(0), Exit: closeBelow(0), HoldDays: intPtr(3)},
	)
	bars := setBars("2330", 12, func(int) float64 { return 100 })
	p := NewPortfolio(d)
	p.ConditionSets = true
	trades := stepAll(&p, d, map[string]Input{"2330": {Daily: bars}}, bars)
	if p.Failed || len(trades) < 2 {
		t.Fatal(p.Failed, trades)
	}
	buy, sell := trades[0], trades[1]
	if buy.Side != "buy" || buy.Set != 1 || buy.Reason != "回檔入場條件" {
		t.Fatal("entered", buy)
	}
	// Bought on day 1; the first set's exit holds every day, but the stock
	// keeps to the second's three days.
	if sell.Side != "sell" || sell.Set != 1 || sell.Reason != "持有期限" || sell.HeldDays != 3 {
		t.Fatal("left", sell)
	}

	// Before research-v13 only the first pair trades: nothing is entered.
	q := NewPortfolio(d)
	if trades := stepAll(&q, d, map[string]Input{"2330": {Daily: bars}}, bars); len(trades) != 0 || q.Failed {
		t.Fatal("research-v12", trades)
	}
}

// Each set's stop loss and take profit apply to the stocks it entered; a
// blank one takes the strategy's.
func TestSetRiskOverrides(t *testing.T) {
	falling := func(i int) float64 { return 100 - 3*float64(i) }
	run := func(sets ...ConditionSet) []Trade {
		d := setDefinition(sets...)
		d.StopLoss = .5
		bars := setBars("2330", 12, falling)
		p := NewPortfolio(d)
		p.ConditionSets = true
		return stepAll(&p, d, map[string]Input{"2330": {Daily: bars}}, bars)
	}
	own := run(ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0), StopLoss: floatPtr(.05)})
	if len(own) < 2 || own[1].Reason != "收盤確認停損" || own[1].HeldDays > 3 {
		t.Fatal("the set's own stop loss", own)
	}
	shared := run(ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0)})
	if len(shared) != 1 {
		t.Fatal("the strategy's 50% stop loss does not trigger in 12 days", shared)
	}
	sets := setDefinition(ConditionSet{Name: "甲", HoldDays: intPtr(5)}, ConditionSet{StopLoss: floatPtr(.1), TakeProfit: floatPtr(.2)}).ConditionSets()
	if sets[0].Name != "甲" || sets[0].HoldDays != 5 || sets[0].StopLoss != 0 || sets[1].Name != "第 2 套" || sets[1].HoldDays != 1000 || sets[1].StopLoss != .1 || sets[1].TakeProfit != .2 {
		t.Fatal(sets)
	}
}

// More matches than places: the first set's stock is bought though the
// second set's ranks higher.
func TestEarlierSetsComeFirst(t *testing.T) {
	d := setDefinition(
		ConditionSet{Entry: closeBelow(60), Exit: closeBelow(0)},
		ConditionSet{Entry: closeAbove(60), Exit: closeBelow(0)},
	)
	d.Descending = true
	low, high := setBars("1101", 6, func(int) float64 { return 50 }), setBars("2330", 6, func(int) float64 { return 200 })
	p := NewPortfolio(d)
	p.ConditionSets = true
	trades := stepAll(&p, d, map[string]Input{"1101": {Daily: low}, "2330": {Daily: high}}, low)
	if len(trades) == 0 || trades[0].Symbol != "1101" || trades[0].Set != 0 {
		t.Fatal(trades)
	}
	if _, held := p.Positions["2330"]; held {
		t.Fatal("the second set's stock took the place")
	}
}

// A set without a value: in a suspension's window the stock is skipped and
// the later sets are not tried; outside one the backtest stops, though a
// later set holds.
func TestASetWithoutAValue(t *testing.T) {
	unknown := Condition{Op: "gt", Left: Operand{Field: "boll_position"}, Right: Operand{Value: -1e9}}
	d := setDefinition(
		ConditionSet{Entry: unknown, Exit: closeBelow(0)},
		ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0)},
	)
	bars := setBars("2330", 3, func(int) float64 { return 100 })
	p := NewPortfolio(d)
	p.ConditionSets = true
	s := Step{}
	p.signal(d, bars, 2, &s, true)
	if !p.Failed || len(s.Diagnostics) != 1 || s.Diagnostics[0].Code != "unknown_condition" || !strings.HasPrefix(s.Diagnostics[0].Message, "第 1 套：") {
		t.Fatal("outside a window", p.Failed, s.Diagnostics)
	}
	bars[2].Values[entryWindowMark] = true
	q := NewPortfolio(d)
	q.ConditionSets, q.SuspensionWindows = true, true
	s = Step{}
	q.signal(d, bars, 2, &s, true)
	if q.Failed || len(q.Pending) != 0 || len(s.Diagnostics) != 1 || s.Diagnostics[0].Code != "suspension_entry" {
		t.Fatal("in a window", q.Failed, q.Pending, s.Diagnostics)
	}
}

func TestConditionSetChecks(t *testing.T) {
	set := ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0)}
	d := setDefinition(set, set, set, set, set, set)
	if e := d.Validate(); e == nil || !strings.Contains(e.Error(), "最多 5 套") {
		t.Fatal(e)
	}
	bad := set
	bad.HoldDays = intPtr(0)
	if e := setDefinition(set, bad).Validate(); e == nil || !strings.Contains(e.Error(), "第 2 套的持有天數") {
		t.Fatal(e)
	}
	wrong := set
	wrong.Entry = Condition{Op: "gt", Left: Operand{Field: "nope"}, Right: Operand{Value: 0.}}
	if e := setDefinition(set, wrong).Validate(); e == nil || !strings.HasPrefix(e.Error(), "第 2 套：") {
		t.Fatal(e)
	}
	ok := setDefinition(ConditionSet{Name: "甲", Entry: closeAbove(1), Exit: closeBelow(2)}, set)
	if e := ok.Validate(); e != nil {
		t.Fatal(e)
	}
	if ok.Entry.Right.Value != 1. || ok.Exit.Right.Value != 2. {
		t.Fatal("Normalize keeps Entry and Exit the first set's", ok.Entry, ok.Exit)
	}
	if conditionSets(ListingEngineVersion) || !conditionSets(EngineVersion) || !newListings(EngineVersion) {
		t.Fatal("research-v13 adds condition sets to research-v12's rules")
	}
}

// The same portfolio sums to the same equity, bit for bit, every time: a
// map's order, which changes from one range to the next, does not reach it.
func TestEquityIsTheSameSum(t *testing.T) {
	p := NewPortfolio(DefaultDefinition())
	p.Cash = 120168.60948
	for i, price := range []float64{33.15, 101.5, 7.83, 245.5, 18.05, 66.6, 12.35, 540, 91.2, 29.95, 0.1, 1e-3} {
		symbol := fmt.Sprintf("%04d", 1101+i*37)
		p.Positions[symbol] = Position{Symbol: symbol, Shares: float64(1000*(i+1)) + .3, LastPrice: price * 1.0000001}
	}
	first := p.Equity()
	for range 500 {
		if v := p.Equity(); v != first {
			t.Fatal(first, v)
		}
	}
}

// A screened pool (research-v15) tries a stock for entry only on a day its
// template selected it; a held stock leaves by its set on any day.
func TestScreenedPoolEntersOnSelectedDays(t *testing.T) {
	d := setDefinition(ConditionSet{Entry: closeAbove(0), Exit: closeAbove(150)})
	bars := setBars("2330", 6, func(i int) float64 { return []float64{100, 100, 100, 160, 100, 100}[i] })
	bars[2].Pool = true
	p := NewPortfolio(d)
	p.ConditionSets, p.ScreenedPool = true, true
	trades := stepAll(&p, d, map[string]Input{"2330": {Daily: bars}}, bars)
	if len(trades) != 2 || trades[0].Signal != bars[2].Key || trades[1].Side != "sell" || trades[1].Signal != bars[3].Key {
		t.Fatal(trades)
	}
	if !screenedPool(EngineVersion) || screenedPool(ExitConditionEngineVersion) || !exitConditions(EngineVersion) {
		t.Fatal("research-v15 adds the screened pool to research-v14's rules")
	}
	s := setDefinition(ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0)})
	s.Screen = &PoolScreen{ScreenerID: 1}
	s.Type = "intraday"
	if e := s.Validate(); e == nil || !strings.Contains(e.Error(), "連動快速選股只支援短線與波段策略") {
		t.Fatal(e)
	}
}
