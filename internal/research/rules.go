package research

import (
	"encoding/json"
	"fmt"
)

// 規則組合 (策略優化模組): a strategy's condition set taken apart into rules
// that can be used again, and put together from them. A combination is an
// ordinary strategy of one condition set, so the engine is the same.

// RuleKinds are the five kinds of rule, in the order a combination names them.
var RuleKinds = []string{"entry", "exit", "stop", "hold", "add"}

// RuleKindNames are the kinds as the page says them.
var RuleKindNames = map[string]string{"entry": "進場", "exit": "出場", "stop": "停損", "hold": "續抱", "add": "加碼"}

// Rule is what one rule says. A kind has only its own parts: an entry its
// condition; an exit its condition, and hold days and take profit; a stop
// its share and condition; a hold its condition; an add its condition, share
// and times. A blank number takes the strategy's.
type Rule struct {
	Condition    *Condition `json:"condition,omitempty"`
	HoldDays     *int       `json:"hold_days,omitempty"`
	TakeProfit   *float64   `json:"take_profit,omitempty"`
	TakeProfitIf *Condition `json:"take_profit_if,omitempty"`
	StopLoss     *float64   `json:"stop_loss,omitempty"`
	AddRatio     *float64   `json:"add_ratio,omitempty"`
	MaxAdds      *int       `json:"max_adds,omitempty"`
}

// ComboSource is where a published version of a combination came from: its
// name and each rule at the version used.
type ComboSource struct {
	ID    int64       `json:"id"`
	Name  string      `json:"name"`
	Rules []ComboRule `json:"rules"`
}

type ComboRule struct {
	Kind    string `json:"kind"`
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Version int    `json:"version"`
}

// ComposeSet puts a combination's rules, by their kind, into one set.
func ComposeSet(name string, rules map[string]Rule) (ConditionSet, error) {
	s := ConditionSet{Name: name}
	entry, exit := rules["entry"], rules["exit"]
	if entry.Condition == nil || exit.Condition == nil {
		return s, fmt.Errorf("組合需要一個進場規則和一個出場規則")
	}
	s.Entry, s.Exit = *entry.Condition, *exit.Condition
	s.HoldDays, s.TakeProfit, s.TakeProfitIf = exit.HoldDays, exit.TakeProfit, exit.TakeProfitIf
	stop, add := rules["stop"], rules["add"]
	s.StopLoss, s.StopLossIf = stop.StopLoss, stop.Condition
	s.HoldIf = rules["hold"].Condition
	s.AddIf, s.AddRatio, s.MaxAdds = add.Condition, add.AddRatio, add.MaxAdds
	return s, nil
}

// ComposeCombo is base, its stock pool, money and costs, trading by the
// combination alone.
func ComposeCombo(base Definition, name string, rules map[string]Rule) (Definition, error) {
	set, err := ComposeSet(name, rules)
	if err != nil {
		return base, err
	}
	base.Sets, base.Combo = []ConditionSet{set}, nil
	base.Normalize()
	return base, base.Validate()
}

// SplitSet takes a set apart. A kind the set has nothing of is left out.
func SplitSet(s ConditionSet) map[string]Rule {
	entry, exit := s.Entry, s.Exit
	out := map[string]Rule{"entry": {Condition: &entry}, "exit": {Condition: &exit, HoldDays: s.HoldDays, TakeProfit: s.TakeProfit, TakeProfitIf: s.TakeProfitIf}}
	if s.StopLoss != nil || s.StopLossIf != nil {
		out["stop"] = Rule{StopLoss: s.StopLoss, Condition: s.StopLossIf}
	}
	if s.HoldIf != nil {
		out["hold"] = Rule{Condition: s.HoldIf}
	}
	if s.AddIf != nil {
		out["add"] = Rule{Condition: s.AddIf, AddRatio: s.AddRatio, MaxAdds: s.MaxAdds}
	}
	return out
}

// ValidateRule says why a rule of a kind cannot be used, by trying it in a
// strategy that is otherwise in order.
func ValidateRule(kind string, r Rule) error {
	if _, ok := RuleKindNames[kind]; !ok {
		return fmt.Errorf("規則類型不正確")
	}
	own := Rule{}
	switch kind {
	case "exit":
		own = Rule{Condition: r.Condition, HoldDays: r.HoldDays, TakeProfit: r.TakeProfit, TakeProfitIf: r.TakeProfitIf}
	case "stop":
		own = Rule{Condition: r.Condition, StopLoss: r.StopLoss}
		if r.Condition == nil && r.StopLoss == nil {
			return fmt.Errorf("停損規則需要停損比例或停損條件")
		}
	case "add":
		own = Rule{Condition: r.Condition, AddRatio: r.AddRatio, MaxAdds: r.MaxAdds}
	default:
		own = Rule{Condition: r.Condition}
	}
	if kind != "stop" && r.Condition == nil {
		return fmt.Errorf("請填寫%s條件", RuleKindNames[kind])
	}
	given, _ := json.Marshal(r)
	kept, _ := json.Marshal(own)
	if string(given) != string(kept) {
		return fmt.Errorf("%s規則有不屬於這一類的設定", RuleKindNames[kind])
	}
	base := DefaultDefinition()
	rules := map[string]Rule{"entry": {Condition: &base.Entry}, "exit": {Condition: &base.Exit}}
	rules[kind] = r
	base.Type = "swing"
	_, err := ComposeCombo(base, "", rules)
	return err
}
