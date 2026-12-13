package research

import (
	"math"
	"testing"
)

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

// A small backtest worked out by hand: two months, three round trips, one
// position left open, and both benchmarks.
func TestAnalyzeBacktestByHand(t *testing.T) {
	profit := func(v float64) *float64 { return &v }
	step := func(date string, equity, cash float64, trades ...Trade) Step {
		return Step{Equity: Equity{Date: date, Equity: equity, Cash: cash}, Trades: trades}
	}
	in := analysisInput{initial: 1000, start: "2026-01-02", names: map[string]string{"1111": "甲", "2222": "乙", "3333": "丙"},
		steps: []Step{
			step("2026-01-30", 1100, 1100,
				Trade{Symbol: "1111", Side: "buy", Key: "2026-01-05", Signal: "2026-01-02", Shares: 1000, Price: 10, Fee: 20, Reason: "入場條件"},
				Trade{Symbol: "1111", Side: "sell", Key: "2026-01-30", Signal: "2026-01-29", Shares: 1000, Price: 12, Fee: 20, Tax: 36, Profit: profit(1924), HeldDays: 18, Reason: "停利"}),
			// The peak, then a fall to 880 and back to 1210 on 03-03.
			step("2026-02-02", 1210, 1210),
			step("2026-02-10", 968, 500,
				Trade{Symbol: "2222", Side: "buy", Key: "2026-02-10", Signal: "2026-02-09", Shares: 1000, Price: 20, Fee: 30, Reason: "入場條件"}),
			step("2026-02-27", 880, 880,
				Trade{Symbol: "2222", Side: "sell", Key: "2026-02-27", Signal: "2026-02-26", Shares: 1000, Price: 18, Fee: 30, Tax: 54, Profit: profit(-2114), HeldDays: 13, Reason: "停損"}),
			step("2026-03-02", 1000, 1000,
				Trade{Symbol: "3333", Side: "buy", Key: "2026-03-02", Signal: "2026-02-27", Shares: 1000, Price: 5, Fee: 10, Reason: "入場條件"},
				Trade{Symbol: "3333", Side: "sell", Key: "2026-03-02", Signal: "2026-03-02", Shares: 1000, Price: 5.1, Fee: 10, Tax: 15, Profit: profit(65), HeldDays: 1, Reason: "停利"}),
			step("2026-03-03", 1210, 600,
				Trade{Symbol: "1111", Side: "buy", Key: "2026-03-03", Signal: "2026-03-02", Shares: 1000, Price: 13, Fee: 20, Reason: "入場條件"}),
		},
		positions: map[string]Position{"1111": {Symbol: "1111", Shares: 1000, Cost: 13020, EntryPrice: 13, EntryKey: "2026-03-03", SignalKey: "2026-03-02", LastPrice: 14, Days: 1}},
		indices: map[string][]indexPoint{
			"TAIEX": {{"2026-01-29", 100}, {"2026-01-30", 102}, {"2026-02-02", 104}, {"2026-03-03", 110}},
			"TPEx":  {{"2026-02-02", 50}, {"2026-03-03", 45}},
		},
	}
	a := analyzeBacktest(in)

	// Equity against the market.
	if len(a.Series) != 6 || !near(a.Series[0].Return, .1) || !near(a.Series[5].Return, .21) || !near(a.Series[2].Exposure, (968-500)/968.) {
		t.Fatal(a.Series)
	}
	if v := a.Series[0].Benchmarks["TAIEX"]; v == nil || !near(*v, .02) {
		t.Fatal("TAIEX counts from the close before the first day", v)
	}
	if v := a.Series[2].Benchmarks["TAIEX"]; v == nil || !near(*v, .04) {
		t.Fatal("a day without an index close keeps the last one", v)
	}
	if a.Series[0].Benchmarks["TPEx"] != nil || a.Series[1].Benchmarks["TPEx"] == nil || !near(*a.Series[1].Benchmarks["TPEx"], 0) {
		t.Fatal("TPEx starts on its first close, within the span", a.Series[0].Benchmarks, a.Series[1].Benchmarks)
	}
	if b := a.Benchmarks[0]; b.Symbol != "TAIEX" || !near(*b.Return, .1) || !near(*b.Excess, .11) {
		t.Fatal(b)
	}
	if b := a.Benchmarks[1]; !near(*b.Return, -.1) || !near(*b.Excess, .31) {
		t.Fatal(b)
	}

	// The deepest fall: from 1210 on 02-02 to 880 on 02-27, back on 03-03.
	if d := a.Drawdown; !near(d.Depth, 880/1210.-1) || d.Peak != "2026-02-02" || d.Trough != "2026-02-27" || d.Recovered != "2026-03-03" || d.Days != 4 {
		t.Fatal(d)
	}
	if a.Volatility == nil || a.Exposure == nil {
		t.Fatal("volatility and exposure")
	}
	if len(a.Months) != 3 || !near(a.Months[0].Return, .1) || !near(a.Months[1].Return, 880/1100.-1) || !near(a.Months[2].Return, 1210/880.-1) {
		t.Fatal(a.Months)
	}

	// Round trips and their statistics.
	if len(a.RoundTrips) != 3 {
		t.Fatal(a.RoundTrips)
	}
	first := a.RoundTrips[0]
	if first.Name != "甲" || first.Entry != "2026-01-05" || first.Signal != "2026-01-02" || first.Exit != "2026-01-30" ||
		!near(first.Cost, 10020) || !near(first.Fees, 76) || !near(first.Return, 1924/10020.) || first.Reason != "停利" {
		t.Fatal(first)
	}
	s := a.Trades
	if s.Closed != 3 || s.Wins != 2 || s.Losses != 1 || !near(*s.WinRate, 2/3.) || s.LongestWins != 1 || s.LongestLosses != 1 {
		t.Fatal(s)
	}
	if !near(*s.Expectancy, (1924-2114+65)/3.) || !near(*s.Payoff, ((1924+65)/2.)/2114) || s.Best.Symbol != "1111" || s.Worst.Symbol != "2222" {
		t.Fatal(s)
	}
	if !near(*s.AverageHeldDays, 32/3.) || !near(*s.AverageLoss, -2114/20030.) {
		t.Fatal(s)
	}
	// 19.2% falls in the 18-20% bin, -10.6% in -12..-10, 1.3% in 0..2.
	count := map[int]int{}
	for i, b := range a.Histogram {
		count[i] = b.Count
	}
	if len(a.Histogram) != 22 || count[20] != 1 || count[5] != 1 || count[11] != 1 || a.Histogram[11].Wins != 1 {
		t.Fatal(a.Histogram)
	}
	if len(a.Reasons) != 2 || a.Reasons[0].Reason != "停利" || a.Reasons[0].Count != 2 || a.Reasons[0].WinRate != 1 || a.Reasons[1].Profit != -2114 {
		t.Fatal(a.Reasons)
	}
	if len(a.Gains) != 2 || a.Gains[0].Symbol != "1111" || len(a.Losses) != 1 || a.Losses[0].Name != "乙" {
		t.Fatal(a.Gains, a.Losses)
	}

	// The position left open, at its last price before a sale's costs.
	if len(a.Open) != 1 || a.Open[0].Name != "甲" || !near(a.Open[0].Value, 14000) || !near(a.Open[0].Profit, 980) || !near(a.Open[0].Return, 980/13020.) {
		t.Fatal(a.Open)
	}
}

// Before any step, or without starting cash, the analysis is empty but whole.
func TestAnalyzeBacktestEmpty(t *testing.T) {
	a := analyzeBacktest(analysisInput{initial: 1000})
	if a.Series == nil || a.RoundTrips == nil || a.Trades.Closed != 0 || a.Trades.WinRate != nil || a.Drawdown.Depth != 0 || a.Volatility != nil {
		t.Fatal(a)
	}
}
