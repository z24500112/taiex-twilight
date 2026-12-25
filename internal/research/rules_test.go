package research

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// A set taken apart and put together again is the set: the same definition,
// so the same trades.
func TestComboIsItsSet(t *testing.T) {
	cond := func(v float64) Condition {
		return Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: v}}
	}
	ptr := func(c Condition) *Condition { return &c }
	five, ratio, zero := 5, .25, 0.
	full := ConditionSet{Name: "完整", Entry: cond(1), Exit: cond(2), HoldDays: &five, StopLoss: &zero, TakeProfit: &ratio, TakeProfitIf: ptr(cond(3)), StopLossIf: ptr(cond(4)),
		HoldIf: ptr(cond(5)), AddIf: ptr(cond(6)), AddRatio: &ratio, MaxAdds: &five}
	for _, set := range []ConditionSet{full, {Name: "簡單", Entry: cond(1), Exit: cond(2)}, {Name: "停損", Entry: cond(1), Exit: cond(2), StopLoss: &zero}, {Name: "加碼", Entry: cond(1), Exit: cond(2), AddIf: ptr(cond(6))}} {
		want := DefaultDefinition()
		want.Type, want.MaxPositions, want.StopLoss = "swing", 7, .1
		want.Sets = []ConditionSet{set}
		want.Normalize()
		rules := map[string]Rule{}
		for kind, r := range SplitSet(set) {
			if err := ValidateRule(kind, r); err != nil {
				t.Fatal(set.Name, kind, err)
			}
			// As the database gives it back.
			raw, _ := json.Marshal(r)
			var back Rule
			if err := json.Unmarshal(raw, &back); err != nil {
				t.Fatal(err)
			}
			rules[kind] = back
		}
		base := want
		base.Sets = []ConditionSet{{Entry: cond(8), Exit: cond(9)}, {Entry: cond(8), Exit: cond(9)}}
		base.Normalize()
		got, err := ComposeCombo(base, set.Name, rules)
		if err != nil {
			t.Fatal(err)
		}
		if a, b := mustJSON(t, got), mustJSON(t, want); a != b {
			t.Fatalf("%s\n%s\n%s", set.Name, a, b)
		}
		if !reflect.DeepEqual(got.ConditionSets(), want.ConditionSets()) {
			t.Fatal(set.Name)
		}
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestValidateRule(t *testing.T) {
	c := Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Value: 1.}}
	held := Condition{Op: "gte", Left: Operand{Field: "position_return"}, Right: Operand{Value: .1}}
	share, big, days := .08, 2., 0
	for _, x := range []struct {
		kind string
		rule Rule
		want string
	}{
		{"entry", Rule{Condition: &c}, ""},
		{"entry", Rule{}, "請填寫進場條件"},
		{"entry", Rule{Condition: &held}, "持有報酬率"},
		{"entry", Rule{Condition: &c, StopLoss: &share}, "不屬於這一類"},
		{"exit", Rule{Condition: &c, HoldDays: &days}, "持有天數"},
		{"stop", Rule{StopLoss: &share}, ""},
		{"stop", Rule{Condition: &held}, ""},
		{"stop", Rule{}, "停損規則需要"},
		{"stop", Rule{StopLoss: &big}, "停損"},
		{"hold", Rule{Condition: &held}, ""},
		{"hold", Rule{Condition: &Condition{Op: "and"}}, "不可空白"},
		{"add", Rule{Condition: &c, AddRatio: &share}, ""},
		{"other", Rule{Condition: &c}, "規則類型"},
	} {
		err := ValidateRule(x.kind, x.rule)
		if x.want == "" && err != nil || x.want != "" && (err == nil || !strings.Contains(err.Error(), x.want)) {
			t.Errorf("%s %s: %v, want %q", x.kind, mustJSON(t, x.rule), err, x.want)
		}
	}
	if _, err := ComposeCombo(DefaultDefinition(), "", map[string]Rule{"entry": {Condition: &c}}); err == nil {
		t.Fatal("a combination without an exit")
	}
}
