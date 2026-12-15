package research

import (
	"strings"
	"testing"
)

func timedTrue(k int, kind, at string, rank float64) TimedResult {
	r := rank
	return TimedResult{Set: k, Kind: kind, At: at, Result: &Explanation{Result: truth(true)}, Rank: &r}
}

func intradayStrategy() Definition {
	d := DefaultDefinition()
	d.Commission, d.MinimumFee, d.Slippage, d.Participation, d.Allocation = 0, 0, 0, 1, .5
	d.Entry = Condition{Op: "gt", Left: Operand{Field: "intraday_change", At: "10:00"}, Right: Operand{Value: .02}}
	d.Exit = Condition{Op: "lt", Left: Operand{Field: "intraday_price", At: "11:00"}, Right: Operand{Field: "close"}}
	return d
}

func intradayPortfolio(d Definition) Portfolio {
	p := NewPortfolio(d)
	p.IntradayConditions, p.ConditionSets, p.ExitConditions, p.HoldAndAdd = true, true, true, true
	return p
}

// Entries decided at their times fill at the next traded minute's open, in
// time order; one without a trade to the close does not fill; none of them
// is decided again at the close.
func TestIntradayEntriesFillTheMinuteAfter(t *testing.T) {
	d := intradayStrategy()
	p := intradayPortfolio(d)
	day := "2026-12-15"
	bar := func(symbol string, close float64, timed TimedResult, fill IntradayFill) Bar {
		b := testBar(day, close)
		b.Symbol = symbol
		b.Timed = []TimedResult{timed}
		b.Fills = map[string]IntradayFill{timed.At: fill}
		b.Entry = &Explanation{Result: truth(true)} // the close's judgement is not the strategy's
		return b
	}
	inputs := map[string]Input{
		"2330": {Daily: []Bar{bar("2330", 110, timedTrue(0, "entry", "10:00", 1), IntradayFill{Minute: "10:01", Price: 105, Volume: 50000})}},
		"2317": {Daily: []Bar{bar("2317", 52, timedTrue(0, "entry", "09:30", 2), IntradayFill{Minute: "09:31", Price: 50, Volume: 20000})}},
		"2454": {Daily: []Bar{bar("2454", 900, timedTrue(0, "entry", "10:00", 3), IntradayFill{})}},
	}
	s := DailyStep(&p, d, inputs, day)
	if len(s.Trades) != 2 || s.Trades[0].Symbol != "2317" || s.Trades[0].Key != day+"T09:31" || s.Trades[0].Price != 50 || s.Trades[0].Signal != day+"T09:30" ||
		s.Trades[1].Symbol != "2330" || s.Trades[1].Key != day+"T10:01" || s.Trades[1].Price != 105 {
		t.Fatalf("trades %+v", s.Trades)
	}
	if s.Trades[0].Shares != 10000 || s.Trades[1].Shares != 4000 {
		t.Fatal("budgets at the time", s.Trades[0].Shares, s.Trades[1].Shares)
	}
	noTrade := false
	for _, x := range s.Diagnostics {
		noTrade = noTrade || x.Symbol == "2454" && x.Code == "intraday_no_trade"
	}
	if !noTrade || len(p.Pending) != 0 {
		t.Fatal("no trade to the close, or a close entry", s.Diagnostics, p.Pending)
	}
}

// A held stock leaves by its 盤中價 exit at its time, not on the day it was
// bought; one past its hold days with a 盤中價 hold condition is decided the
// next day at its time.
func TestIntradayExitsAndHoldDecideAtTheirTime(t *testing.T) {
	d := intradayStrategy()
	hold := Condition{Op: "gt", Left: Operand{Field: "intraday_price", At: "10:00"}, Right: Operand{Field: "close"}}
	d.Sets = []ConditionSet{{Entry: d.Entry, Exit: d.Exit, HoldIf: &hold}}
	d.HoldDays = 2
	p := intradayPortfolio(d)
	before, day := "2026-12-14", "2026-12-15"
	held := func(symbol, entered string, days int) {
		p.Positions[symbol] = Position{Symbol: symbol, Shares: 1000, Cost: 100000, EntryPrice: 100, EntryDate: entered, Days: days, LastPrice: 100}
	}
	held("2330", "2026-12-10", 1)
	held("2317", day, 0)
	held("2454", "2026-12-10", 2)
	p.Cash -= 300000
	series := func(symbol string, exit bool, price float64) []Bar {
		a, b := testBar(before, 100), testBar(day, 99)
		a.Symbol, b.Symbol = symbol, symbol
		r := TimedResult{Set: 0, Kind: "exit", At: "11:00", Result: &Explanation{Result: truth(exit)}}
		b.Timed = []TimedResult{r}
		b.Values["intraday_price@10:00"] = price
		b.Fills = map[string]IntradayFill{"11:00": {Minute: "11:01", Price: 98, Volume: 9000}, "10:00": {Minute: "10:02", Price: 97, Volume: 9000}}
		return []Bar{a, b}
	}
	inputs := map[string]Input{"2330": {Daily: series("2330", true, 101)}, "2317": {Daily: series("2317", true, 101)}, "2454": {Daily: series("2454", false, 99)}}
	// 2454 reached its hold days at the last close: the hold condition reads 盤中價.
	if pos := p.Positions["2454"]; true {
		pos.HoldPending = true
		p.Positions["2454"] = pos
	}
	s := DailyStep(&p, d, inputs, day)
	sales := map[string]Trade{}
	for _, tr := range s.Trades {
		sales[tr.Symbol] = tr
	}
	if tr := sales["2330"]; tr.Key != day+"T11:01" || tr.Reason != "出場條件" || tr.Price != 98 {
		t.Fatalf("exit %+v", tr)
	}
	if _, sold := sales["2317"]; sold {
		t.Fatal("sold on the day it was bought")
	}
	if tr := sales["2454"]; tr.Key != day+"T10:02" || tr.Reason != "持有期限" {
		t.Fatalf("hold %+v (%v)", tr, s.Diagnostics)
	}
	// The close leaves the 盤中價 exit to the next day.
	if _, ok := p.Pending["2317"]; ok {
		t.Fatal("a 盤中價 exit decided at the close")
	}
}

// The snapshot judges a day's 盤中價 entry on the trading days before, the
// last with the day's 盤中價 values: the day's own close is not read.
func TestJudgeIntradayReadsTheDayBefore(t *testing.T) {
	d := intradayStrategy()
	d.Entry = Condition{Op: "gt", Left: Operand{Field: "intraday_price", At: "10:00"}, Right: Operand{Field: "close"}}
	bars := []Bar{testBar("2026-12-11", 100), testBar("2026-12-14", 105), testBar("2026-12-15", 120)}
	sets := d.ConditionSets()
	r := judgeIntraday(d, sets, bars, 2, map[string]any{"intraday_price@10:00": 110.}, nil)
	if len(r) != 2 || r[1].Kind != "exit" || r[0].Kind != "entry" || r[0].At != "10:00" || !*r[0].Result.Result || r[0].Rank == nil || *r[0].Rank != 105*10000000 {
		t.Fatalf("%+v", r)
	}
	if bars[1].Values["intraday_price@10:00"] != nil {
		t.Fatal("the bar before kept the day's values")
	}
	r = judgeIntraday(d, sets, bars, 2, nil, map[string]ChipFieldInfo{"intraday_price@10:00": {Reason: "到 10:00 前沒有成交"}})
	if r[0].Result.Result != nil || !r[0].NoTrade {
		t.Fatalf("no trade %+v", r[0])
	}
}

func TestIntradayFillIsTheTradedMinuteAfter(t *testing.T) {
	day := intradayDay{bars: []intradayBar{
		{minute: 10 * 60, open: 10, volume: 1000},
		{minute: 10*60 + 1, open: 10.5, volume: 0},
		{minute: 10*60 + 2, open: 10.6, volume: 2000},
		{minute: 13*60 + 30, open: 11, volume: 9000},
	}}
	if f := day.fill("10:00"); f.Minute != "10:02" || f.Price != 10.6 || f.Volume != 2000 {
		t.Fatal(f)
	}
	if f := day.fill("13:25"); f.Minute != "13:30" || f.Price != 11 {
		t.Fatal("closing auction", f)
	}
	if f := (intradayDay{bars: day.bars[:3]}).fill("10:02"); f.Price != 0 || f.Missing != "" {
		t.Fatal("no trade to the close", f)
	}
	if f := (intradayDay{reason: "該日沒有官方分鐘 K"}).fill("10:00"); f.Missing == "" {
		t.Fatal("missing minutes", f)
	}
}

func TestIntradayStrategyValidation(t *testing.T) {
	d := intradayStrategy()
	if e := d.Validate(); e != nil {
		t.Fatal(e)
	}
	for name, change := range map[string]func(*Definition){
		"latest":    func(d *Definition) { d.Entry.Left.At = IntradayLatest },
		"close":     func(d *Definition) { d.Entry.Left.At = "13:30" },
		"day trade": func(d *Definition) { d.Type = "intraday" },
		"sort":      func(d *Definition) { d.Sort = Operand{Field: "intraday_price", At: "10:00"} },
		"lag":       func(d *Definition) { d.Entry.Left.Lag = 1 },
	} {
		c := intradayStrategy()
		change(&c)
		if e := c.Validate(); e == nil {
			t.Error(name, "accepted")
		} else if name == "latest" && !strings.Contains(e.Error(), "09:01～13:25") {
			t.Error(name, e)
		}
	}
}
