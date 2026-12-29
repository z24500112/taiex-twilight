package research

import (
	"context"
	"errors"
	"fmt"
	"math"

	"twstock/internal/store"
)

// 個股提醒 (策略優化模組): a held stock followed day by day as a backtest
// follows it, its days, return, fall from the highest close, dividends and
// corporate actions the same, and a rule that says when to look at it.

// ReminderRule is when a position's member wants to be told: on its Nth day
// held, when a condition holds, or both, joined by Op.
type ReminderRule struct {
	Days      int        `json:"days,omitempty"`
	Op        string     `json:"op,omitempty"`
	Condition *Condition `json:"condition,omitempty"`
}

func (r ReminderRule) Validate() error {
	if r.Days < 0 || r.Days > 1250 {
		return errors.New("提醒天數需為 1～1250")
	}
	if r.Days == 0 && r.Condition == nil {
		return errors.New("請設定提醒天數或提醒條件")
	}
	if r.Days > 0 && r.Condition != nil && r.Op != "and" && r.Op != "or" {
		return errors.New("請選擇天數與條件要同時成立或任一成立")
	}
	if r.Condition == nil {
		return nil
	}
	if err := ValidateRule("hold", Rule{Condition: r.Condition}); err != nil {
		return err
	}
	for id := range NeededFields(r.definition()) {
		if f, _ := FieldByID(id); f.Intraday {
			return fmt.Errorf("%s不能用在個股提醒；盤中的提醒請用「通知設定」的規則", f.Name)
		}
	}
	return nil
}

// definition is a strategy that holds the stock and never sells it.
func (r ReminderRule) definition() Definition {
	never := Condition{Op: "lt", Left: Operand{Field: "close"}, Right: Operand{Value: 0.}}
	d := DefaultDefinition()
	d.Type, d.HoldDays, d.StopLoss, d.TakeProfit = "swing", math.MaxInt32, 0, 0
	d.Sort = Operand{Field: "close"}
	d.Sets = []ConditionSet{{Entry: never, Exit: never, HoldIf: r.Condition}}
	d.Normalize()
	return d
}

// Sources are what a day of the rule waits for, as WaitedSources.
func (r ReminderRule) Sources() []string { return waitedSources(NeededFields(r.definition())) }

// PositionDay is a held stock on a day. Condition is nil when it could not
// be judged, and Problem says why.
type PositionDay struct {
	Date      string       `json:"date"`
	Days      int          `json:"days"`
	Close     float64      `json:"close"`
	Return    float64      `json:"return"`
	Drawdown  float64      `json:"drawdown"`
	Condition *bool        `json:"condition,omitempty"`
	Evidence  *Explanation `json:"evidence,omitempty"`
	Problem   string       `json:"problem,omitempty"`
}

// Holds is whether the rule holds on the day; nil when that is not known.
func (r ReminderRule) Holds(day PositionDay) *bool {
	reached := r.Days > 0 && day.Days >= r.Days
	switch {
	case r.Condition == nil:
		return &reached
	case r.Days == 0:
		return day.Condition
	case r.Op == "or":
		if reached {
			return &reached
		}
		return day.Condition
	case !reached:
		return &reached
	}
	return day.Condition
}

// OwnPosition is a stock the member bought at a price, without costs: its
// return is the price's, dividends added.
func OwnPosition(date string, price float64) Position {
	return Position{Shares: 1000, Cost: price * 1000, EntryPrice: price, EntryDate: date, EntryKey: date, SignalKey: date, LastPrice: price, PeakClose: price}
}

// FollowPosition takes a position through the trading days to day: from its
// entry's own, or, for one a backtest held on asOf, from the day after.
func FollowPosition(ctx context.Context, s *store.Store, symbol string, pos Position, asOf, day string, rule ReminderRule) ([]PositionDay, error) {
	start, last := asOf, asOf
	if asOf == "" {
		// Bought on its entry day, at the price after that day's events.
		start, last = pos.EntryDate, pos.EntryDate
	}
	out := []PositionDay{}
	if day < start {
		return out, nil
	}
	d := rule.definition()
	d.Symbols, d.IncludeETF = []string{symbol}, true
	list, err := Universe(ctx, s, d, start, day)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return out, nil
	}
	input, err := Load(ctx, s, d, list[0], start, day)
	if err != nil {
		return nil, err
	}
	pos.Set, pos.PeakClose = 0, math.Max(pos.PeakClose, math.Max(pos.LastPrice, pos.EntryPrice))
	p := NewPortfolio(d)
	p.SuspensionWindows, p.UntradedDays, p.CorporateActions, p.ConditionSets, p.ExitConditions, p.DelistingDays = true, true, true, true, true, true
	p.CorporateTerms = true
	p.Positions[symbol], p.Last = pos, last
	inputs := map[string]Input{symbol: input}
	for i, b := range input.Daily {
		if b.Date > day || b.Date < start || asOf != "" && b.Date <= asOf {
			continue
		}
		step := DailyStep(&p, d, inputs, b.Date)
		held, ok := p.Positions[symbol]
		if p.Failed || !ok {
			problem := "這天的行情或公司行動資料不完整"
			if n := len(step.Diagnostics); n > 0 {
				problem = step.Diagnostics[n-1].Message
			}
			return append(out, PositionDay{Date: b.Date, Days: held.Days, Close: held.LastPrice, Problem: problem}), nil
		}
		x := PositionDay{Date: b.Date, Days: held.Days, Close: held.LastPrice, Return: (held.Shares*held.LastPrice + held.Income - held.Cost) / held.Cost}
		if held.PeakClose > 0 {
			x.Drawdown = (held.PeakClose - held.LastPrice) / held.PeakClose
		}
		switch {
		case b.Values["terminated"] == true:
			x.Problem = "已終止上市"
		case b.Close <= 0 || b.Gap:
			x.Problem = "這天沒有成交，條件不判斷"
		case rule.Condition != nil:
			view := positionView(d, []Condition{*rule.Condition}, input.Daily, i, held, x.Return)
			e := Evaluate(*rule.Condition, view, len(view)-1)
			x.Condition, x.Evidence = e.Result, &e
			if e.Result == nil {
				x.Problem = "條件用到的資料不足"
			}
		}
		out = append(out, x)
	}
	return out, nil
}
