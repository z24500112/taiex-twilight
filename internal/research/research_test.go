package research

import (
	"math"
	"testing"
)

func testBar(key string, close float64) Bar {
	return Bar{Key: key, Date: key[:10], Symbol: "2330", Market: "twse", Kind: "stock", Open: close, High: close + 1, Low: close - .5, Close: close, Volume: 10000000, Amount: close * 10000000, Values: map[string]any{"close": close, "amount": close * 10000000, "limit_up": 1000., "limit_down": 1., "daytrade_eligible": true, "previous_volume": 10000000., "previous_amount": 1000000000.}}
}
func TestConditionUnknownAndCross(t *testing.T) {
	bars := []Bar{testBar("2026-01-02", 10), testBar("2026-01-05", 11)}
	leaf := Condition{Op: "gt", Left: Operand{Field: "trust_net"}, Right: Operand{Value: 0.}}
	if Evaluate(Condition{Op: "not", Children: []Condition{leaf}}, bars, 1).Result != nil {
		t.Fatal("NOT converted missing to true")
	}
	cross := Condition{Op: "cross_up", Left: Operand{Field: "close"}, Right: Operand{Value: 10.}}
	if x := Evaluate(cross, bars, 1); x.Result == nil || !*x.Result {
		t.Fatal(x)
	}
	bars[1].Gap = true
	if Evaluate(cross, bars, 1).Result != nil {
		t.Fatal("crossed unknown gap")
	}
	bars[1].Gap = false
	leaf = Condition{Op: "gte", Left: Operand{Field: "close"}, Right: Operand{Value: 10.}}
	if x := Evaluate(Condition{Op: "consecutive", Window: 2, Children: []Condition{leaf}}, bars, 1); x.Result == nil || !*x.Result {
		t.Fatal(x)
	}
	if Value(bars, 1, Operand{Field: "close", Aggregate: "sum", Window: 2}) != 21. {
		t.Fatal("sum")
	}
	if Value(bars, 0, Operand{Field: "close", Lag: 1}) != nil {
		t.Fatal("negative index")
	}
}
func TestTechnicalWarmupAndPopulationVariance(t *testing.T) {
	bars := []Bar{}
	for i := 0; i < 150; i++ {
		bars = append(bars, testBar("2026-01-02", float64(i+1)))
	}
	Technical(bars, DefaultDefinition())
	if bars[18].Values["boll_middle"] != nil || bars[19].Values["boll_middle"] != 10.5 {
		t.Fatal("Bollinger warmup")
	}
	want := 10.5 + 2*math.Sqrt(33.25)
	if math.Abs(number(bars[19].Values["boll_upper"])-want) > 1e-10 {
		t.Fatal("population variance")
	}
	if bars[137].Values["squeeze"] != nil || bars[138].Values["squeeze"] == nil {
		t.Fatal("139 bar squeeze warmup")
	}
	if bars[32].Values["osc"] != nil || bars[33].Values["osc"] == nil {
		t.Fatal("MACD SMA seed warmup")
	}
	if math.Abs(number(bars[80].Values["dif"])-number(bars[80].Values["macd_signal"])-number(bars[80].Values["osc"])) > 1e-12 {
		t.Fatal("OSC doubled")
	}
	flat := []Bar{}
	for i := 0; i < 20; i++ {
		b := testBar("2026-01-02", 100)
		b.High = 100
		b.Low = 100
		flat = append(flat, b)
	}
	Technical(flat, DefaultDefinition())
	if flat[8].Values["k"] != 50. || flat[8].Values["d"] != 50. {
		t.Fatal("flat KD")
	}
	gap := make([]Bar, 45)
	for i := range gap {
		gap[i] = testBar("2026-01-02", 100)
	}
	gap[20].Gap = true
	Technical(gap, DefaultDefinition())
	if gap[38].Values["sma"] != nil || gap[39].Values["sma"] != 100. {
		t.Fatal("gap did not restart warmup")
	}
}
func TestPortfolioNextOpenCostAndPendingExit(t *testing.T) {
	d := DefaultDefinition()
	d.Commission = 0
	d.MinimumFee = 0
	d.Slippage = 0
	d.HoldDays = 1
	d.Entry = Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: 0.}}
	d.Exit = Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: 9999.}}
	a, b, c := testBar("2026-01-02", 100), testBar("2026-01-05", 110), testBar("2026-01-06", 120)
	input := map[string]Input{"2330": {Daily: []Bar{a, b, c}}}
	p := NewPortfolio(d)
	first := DailyStep(&p, d, input, a.Date)
	if len(first.Trades) != 0 || len(p.Pending) != 1 {
		t.Fatal("same close fill")
	}
	// Enough budget for a whole lot; the order budget was fixed at signal equity.
	d.Allocation = .5
	p.Pending["2330"] = Order{Symbol: "2330", Signal: a.Key, Budget: 500000, Rank: 1}
	second := DailyStep(&p, d, input, b.Date)
	if len(second.Trades) != 1 || second.Trades[0].Price != 110 {
		t.Fatal(second)
	}
	input["2330"].Daily[2].Values["limit_down"] = 120.
	third := DailyStep(&p, d, input, c.Date)
	if len(third.Trades) != 0 || !p.Pending["2330"].Sell {
		t.Fatal("limit down sold or lost pending exit")
	}
	input["2330"].Daily[2].Values["limit_down"] = 1.
	third = DailyStep(&p, d, input, c.Date)
	if len(third.Trades) != 1 || third.Trades[0].Tax != 1440 {
		t.Fatal(third)
	}
}
func TestIntradayUsesCompletedBarsAndFailsUnclosed(t *testing.T) {
	d := DefaultDefinition()
	d.Type = "intraday"
	d.Interval = 1
	d.Commission = 0
	d.MinimumFee = 0
	d.Slippage = 0
	d.Allocation = .5
	d.Entry = Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: 0.}}
	d.Exit = Condition{Op: "lt", Left: Operand{Field: "close"}, Right: Operand{Value: 0.}}
	a := testBar("2026-01-05T09:00", 100)
	b := testBar("2026-01-05T09:01", 101)
	c := testBar("2026-01-05T13:20", 102)
	beforeClose := testBar("2026-01-05T13:19", 102)
	day := testBar("2026-01-05", 102)
	sig := testBar("2026-01-05T09:01", 100)
	sig.Values["amount"] = 1e9
	inputs := map[string]Input{"2330": {Instrument: Instrument{Symbol: "2330", Market: "twse"}, Daily: []Bar{day}, Minutes: []Bar{a, b, beforeClose, c}}}
	signals := map[string][]Bar{"2330": {sig}}
	p := NewPortfolio(d)
	s := IntradayStep(&p, d, inputs, signals, day.Date)
	if p.Failed || len(s.Trades) != 2 || s.Trades[0].Key != b.Key || s.Trades[1].Key != c.Key {
		t.Fatal(s, p)
	}
	inputs["2330"].Minutes[3].Volume = 0
	p = NewPortfolio(d)
	s = IntradayStep(&p, d, inputs, signals, day.Date)
	if !p.Failed || len(p.Positions) != 1 {
		t.Fatal("invented end-of-day fill", s, p)
	}
}
func TestValidationAndTaxPeriods(t *testing.T) {
	d := DefaultDefinition()
	if e := d.Validate(); e != nil {
		t.Fatal(e)
	}
	d.Entry = Condition{Op: "and"}
	if d.Validate() == nil {
		t.Fatal("empty group")
	}
	d = DefaultDefinition()
	d.Allocation = math.Inf(1)
	if d.Validate() == nil {
		t.Fatal("infinite allocation")
	}
	if v, e := Tax("stock", "2026-11-05", true, true); e != nil || v != .0015 {
		t.Fatal(v, e)
	}
	if _, e := Tax("stock", "2028-01-02", true, true); e == nil {
		t.Fatal("future tax assumed")
	}
}
