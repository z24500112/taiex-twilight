package research

import (
	"strings"
	"testing"
)

func positionField(id string) Operand { return Operand{Field: id} }
func atLeast(o Operand, v float64) Condition {
	return Condition{Op: "gte", Left: o, Right: Operand{Value: v}}
}

// exitRun: one stock closing at prices, entered on the first day by a set
// with the risk conditions given, its stop loss and take profit off and its
// hold days 1000. It returns the first sale.
func exitRun(t *testing.T, prices []float64, takeIf, stopIf *Condition, exitConditions bool) (Trade, bool) {
	t.Helper()
	d := setDefinition(ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0), TakeProfitIf: takeIf, StopLossIf: stopIf})
	bars := setBars("2330", len(prices), func(i int) float64 { return prices[i] })
	p := NewPortfolio(d)
	p.ConditionSets, p.ExitConditions = true, exitConditions
	for _, trade := range stepAll(&p, d, map[string]Input{"2330": {Daily: bars}}, bars) {
		if trade.Side == "sell" {
			return trade, true
		}
	}
	if p.Failed {
		t.Fatal("stopped")
	}
	return Trade{}, false
}

// A take-profit condition on the position's return: bought at 100 on day 1,
// the close of day 4 is 112, the first 10% above; sold the next open.
func TestTakeProfitCondition(t *testing.T) {
	take := atLeast(positionField("position_return"), .1)
	prices := []float64{100, 100, 104, 108, 112, 116, 120, 124}
	sold, ok := exitRun(t, prices, &take, nil, true)
	if !ok || sold.Reason != "停利條件" || sold.Signal != setBars("2330", 8, func(int) float64 { return 0 })[4].Key || sold.Evidence.Result == nil || !*sold.Evidence.Result {
		t.Fatal(ok, sold)
	}
	// Before research-v14 the condition is not read: the stock stays.
	if _, ok := exitRun(t, prices, &take, nil, false); ok {
		t.Fatal("research-v13 sold by a take-profit condition")
	}
}

// A trailing stop: the close falls 5% below the highest since the purchase.
// Bought at 100, it peaks at 120; 113 is the first close 5% under it.
func TestTrailingStopCondition(t *testing.T) {
	stop := atLeast(positionField("position_drawdown"), .05)
	prices := []float64{100, 100, 110, 120, 118, 116, 113, 110, 105}
	sold, ok := exitRun(t, prices, nil, &stop, true)
	days := setBars("2330", len(prices), func(int) float64 { return 0 })
	if !ok || sold.Reason != "停損條件" || sold.Signal != days[6].Key {
		t.Fatal(ok, sold)
	}
}

// A condition reading back: held two days or more (the purchase day is the
// first) and closing under the day before. Bought on day 1, whose close of
// 97 falls but is the first day held; day 5's 102 is the next fall.
func TestExitConditionReadsBack(t *testing.T) {
	fell := Condition{Op: "lt", Left: Operand{Field: "close"}, Right: Operand{Field: "close", Lag: 1}}
	take := Condition{Op: "and", Children: []Condition{atLeast(positionField("position_days"), 2), fell}}
	prices := []float64{100, 97, 98, 101, 103, 102, 99}
	sold, ok := exitRun(t, prices, &take, nil, true)
	days := setBars("2330", len(prices), func(int) float64 { return 0 })
	if !ok || sold.Reason != "停利條件" || sold.Signal != days[5].Key {
		t.Fatal(ok, sold)
	}
}

// The highest close follows a par-value change as the last price does.
func TestPeakCloseFollowsASplit(t *testing.T) {
	bars := actionBars("2022-07-05", "2022-07-13", 2485, 683, 560)
	pos := Position{Symbol: "6415", Shares: 1000, EntryPrice: 2400, LastPrice: 2485, PeakClose: 2600, Cost: 2400000}
	got, _, _, _, block := corporateAction(pos, Event{Date: "2022-07-13", Kind: "split", Evidence: map[string]any{"type": "面額變更", "before_price": 2485., "after_price": 621.25}}, bars, "2022-07-13", false)
	if block != "" || got.PeakClose != 650 {
		t.Fatal(block, got.PeakClose)
	}
}

func TestExitConditionChecks(t *testing.T) {
	set := ConditionSet{Entry: closeAbove(0), Exit: closeBelow(0)}
	check := func(want string, edit func(*Definition)) {
		t.Helper()
		d := setDefinition(set)
		edit(&d)
		d.Normalize()
		if e := d.Validate(); e == nil || !strings.Contains(e.Error(), want) {
			t.Fatal(want, e)
		}
	}
	check("持有報酬率只能用在停利、停損條件", func(d *Definition) {
		d.Sets[0].Entry = atLeast(positionField("position_return"), 0)
	})
	check("持有天數只能用在停利、停損條件", func(d *Definition) { d.Sort = positionField("position_days") })
	check("只能比較當天的值", func(d *Definition) {
		c := atLeast(Operand{Field: "position_return", Lag: 1}, 0)
		d.Sets[0].TakeProfitIf = &c
	})
	check("只能比較當天的值", func(d *Definition) {
		c := Condition{Op: "consecutive", Window: 3, Children: []Condition{atLeast(positionField("position_return"), 0)}}
		d.Sets[0].StopLossIf = &c
	})
	check("停利、停損、續抱、加碼條件只支援短線與波段策略", func(d *Definition) {
		c := atLeast(positionField("position_return"), .1)
		d.Type, d.Sets[0].TakeProfitIf = "intraday", &c
	})
	good := setDefinition(set)
	take := Condition{Op: "and", Children: []Condition{atLeast(positionField("position_return"), .1), closeBelow(1e9)}}
	good.Sets[0].TakeProfitIf = &take
	if e := good.Validate(); e != nil {
		t.Fatal(e)
	}
	if NeededFields(good)["position_return"] {
		t.Fatal("a position's field loads nothing")
	}
	screen := DefaultScreen()
	screen.Condition = atLeast(positionField("position_return"), 0)
	if e := screen.Validate(); e == nil || !strings.Contains(e.Error(), "只能用在停利、停損條件") {
		t.Fatal("screening", e)
	}
	f, _ := FieldByID("position_drawdown")
	if !f.Position || f.Unit != "小數比例" || !exitConditions(EngineVersion) || exitConditions(ConditionSetEngineVersion) || !conditionSets(EngineVersion) {
		t.Fatal(f, "research-v14 adds exit conditions to research-v13's rules")
	}
}
