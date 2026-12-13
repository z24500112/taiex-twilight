package research

import (
	"math"
	"testing"
)

// holdRun steps one stock closing at prices, entered on the first day by a
// set holding hold days 2, with the hold and add conditions given; it
// returns the trades and the portfolio.
func holdRun(prices []float64, edit func(*ConditionSet), holdAndAdd bool) ([]Trade, Portfolio) {
	set := ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0), HoldDays: intPtr(2)}
	edit(&set)
	d := setDefinition(set)
	d.Allocation = .5
	bars := setBars("2330", len(prices), func(i int) float64 { return prices[i] })
	p := NewPortfolio(d)
	p.ConditionSets, p.ExitConditions, p.HoldAndAdd = true, true, holdAndAdd
	p.SuspensionWindows = true
	return stepAll(&p, d, map[string]Input{"2330": {Daily: bars}}, bars), p
}

func sells(trades []Trade) []Trade {
	out := []Trade{}
	for _, t := range trades {
		if t.Side == "sell" {
			out = append(out, t)
		}
	}
	return out
}

// Kept past its two days while the close stays above 100; sold the day
// it does not.
func TestHoldConditionKeepsTheStock(t *testing.T) {
	hold := closeAbove(100)
	prices := []float64{101, 101, 102, 103, 104, 99, 98, 97}
	days := setBars("2330", len(prices), func(int) float64 { return 0 })
	trades, _ := holdRun(prices, func(s *ConditionSet) { s.HoldIf = &hold }, true)
	sold := sells(trades)
	if len(sold) == 0 || sold[0].Signal != days[5].Key || sold[0].Reason != "持有期限" || !sold[0].Extended || sold[0].HeldDays != 5 {
		t.Fatal(sold)
	}
	// Before research-v16 the stock leaves at its two days.
	trades, _ = holdRun(prices, func(s *ConditionSet) { s.HoldIf = &hold }, false)
	if sold := sells(trades); len(sold) == 0 || sold[0].Signal != days[2].Key || sold[0].Extended {
		t.Fatal("research-v15", sold)
	}
}

// Kept past its days, a stock still leaves by its stop loss.
func TestHoldConditionLeavesTheStops(t *testing.T) {
	hold := closeAbove(50)
	prices := []float64{110, 110, 109, 108, 100, 99, 98}
	trades, _ := holdRun(prices, func(s *ConditionSet) { s.HoldIf, s.StopLoss = &hold, floatPtr(.05) }, true)
	sold := sells(trades)
	if len(sold) == 0 || sold[0].Reason != "收盤確認停損" || !sold[0].Extended {
		t.Fatal(sold)
	}
}

// A hold condition without a value: in a suspension's window it does not
// keep the stock; outside one it stops the backtest.
func TestHoldConditionWithoutAValue(t *testing.T) {
	unknown := Condition{Op: "gt", Left: Operand{Field: "boll_position"}, Right: Operand{Value: -1e9}}
	d := setDefinition(ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0), HoldDays: intPtr(2), HoldIf: &unknown})
	bars := setBars("2330", 3, func(int) float64 { return 100 })
	pos := Position{Symbol: "2330", Shares: 1000, Cost: 100000, LastPrice: 100, Days: 2}
	run := func(window bool) (Portfolio, Step) {
		p := NewPortfolio(d)
		p.ConditionSets, p.ExitConditions, p.HoldAndAdd, p.SuspensionWindows = true, true, true, true
		p.Positions["2330"] = pos
		b := bars
		b[2].Values = map[string]any{"close": 100.}
		if window {
			b[2].Values[exitWindowMark] = true
		}
		s := Step{}
		p.signal(d, b, 2, &s, true)
		return p, s
	}
	p, s := run(true)
	if p.Failed || !p.Pending["2330"].Sell || p.Pending["2330"].Reason != "持有期限" {
		t.Fatal("in a window", p.Failed, p.Pending, s.Diagnostics)
	}
	p, s = run(false)
	if !p.Failed || len(s.Diagnostics) != 1 || s.Diagnostics[0].Code != "unknown_exit" {
		t.Fatal("outside one", p.Failed, s.Diagnostics)
	}
}

// Added to while up 2% or more: twice at most, each half a stock's
// allocation of the equity then; its price the average, its stops on it.
func TestAddCondition(t *testing.T) {
	add := atLeast(positionField("position_return"), .02)
	prices := []float64{100, 100, 103, 106, 109, 112, 115, 118}
	trades, p := holdRun(prices, func(s *ConditionSet) { s.AddIf, s.HoldDays = &add, intPtr(100) }, true)
	buys := []Trade{}
	for _, x := range trades {
		if x.Side == "buy" {
			buys = append(buys, x)
		}
	}
	if len(buys) != 3 || buys[0].Add || !buys[1].Add || !buys[2].Add || buys[1].Reason != "加碼條件" {
		t.Fatal(buys)
	}
	pos := p.Positions["2330"]
	shares, cost := 0., 0.
	for _, b := range buys {
		shares, cost = shares+b.Shares, cost+b.Shares*b.Price
	}
	if pos.Adds != 2 || pos.Shares != shares || math.Abs(pos.Cost-cost) > 1e-6 || math.Abs(pos.EntryPrice-cost/shares) > 1e-9 {
		t.Fatal(pos, shares, cost)
	}
	// The first add: half of half the equity at the close of day 2.
	equity := 1e6 - buys[0].Shares*buys[0].Price + buys[0].Shares*103
	if want := math.Floor(equity*.5*.5/106/1000) * 1000; buys[1].Shares != want {
		t.Fatal(buys[1].Shares, want)
	}
	// Before research-v16 nothing is added.
	trades, _ = holdRun(prices, func(s *ConditionSet) { s.AddIf, s.HoldDays = &add, intPtr(100) }, false)
	for _, x := range trades {
		if x.Add {
			t.Fatal("research-v15 added", trades)
		}
	}
}

// A day's purchases: sales, then new entries, then adds.
func TestNewEntriesComeBeforeAdds(t *testing.T) {
	p := NewPortfolio(DefaultDefinition())
	p.Pending["A"] = Order{Symbol: "A", Add: true, Rank: 1e9}
	p.Pending["B"] = Order{Symbol: "B", Rank: 1}
	p.Pending["C"] = Order{Symbol: "C", Sell: true}
	d := DefaultDefinition()
	d.Descending = true
	got := []string{}
	for _, o := range orderedOrders(&p, d) {
		got = append(got, o.Symbol)
	}
	if len(got) != 3 || got[0] != "C" || got[1] != "B" || got[2] != "A" {
		t.Fatal(got)
	}
}

// A round trip with an add: its cost and fees sum both purchases, its
// price their average.
func TestRoundTripSumsTheAdds(t *testing.T) {
	profit := 2000*120 - 60. - 720 - (100000 + 10 + 110000 + 11)
	in := analysisInput{initial: 1e6, start: "2026-03-02", names: map[string]string{}, indices: map[string][]indexPoint{}, positions: map[string]Position{}, steps: []Step{
		{Equity: Equity{Date: "2026-03-02", Equity: 1e6}, Trades: []Trade{{Symbol: "2330", Side: "buy", Key: "2026-03-02", Shares: 1000, Price: 100, Fee: 10}}},
		{Equity: Equity{Date: "2026-03-03", Equity: 1e6}, Trades: []Trade{{Symbol: "2330", Side: "buy", Key: "2026-03-03", Shares: 1000, Price: 110, Fee: 11, Add: true}}},
		{Equity: Equity{Date: "2026-03-04", Equity: 1e6}, Trades: []Trade{{Symbol: "2330", Side: "sell", Key: "2026-03-04", Shares: 2000, Price: 120, Fee: 60, Tax: 720, Profit: &profit, HeldDays: 3, Extended: true}}},
	}}
	a := analyzeBacktest(in)
	if len(a.RoundTrips) != 1 {
		t.Fatal(a.RoundTrips)
	}
	trip := a.RoundTrips[0]
	if trip.Entry != "2026-03-02" || trip.Adds != 1 || !trip.Extended || trip.Cost != 210021 || trip.EntryPrice != 105 || trip.Fees != 801 || math.Abs(trip.Return-profit/210021) > 1e-12 {
		t.Fatal(trip)
	}
	if h := a.HoldAdd; h == nil || h.Added != 1 || h.Adds != 1 || h.Extended != 1 || h.NotAddedReturn != nil {
		t.Fatal(h)
	}
	if !holdAndAdd(EngineVersion) || holdAndAdd(ScreenedPoolEngineVersion) || !screenedPool(EngineVersion) {
		t.Fatal("research-v16 adds hold and add conditions to research-v15's rules")
	}
}
