package research

import "testing"

// A condition that lacks nothing but a growth of revenue nobody can work out
// does not hold; one that lacks another figure too is still without a value.
func TestConditionWithoutAGrowthOfRevenue(t *testing.T) {
	none := map[string]ChipFieldInfo{"revenue_yoy": {Reason: growthAbsent}}
	bars := []Bar{
		{Values: map[string]any{"revenue_yoy": 0.1, "close": 10.}},
		{Values: map[string]any{"revenue_yoy": 0.3, "close": 10.}},
		{Values: map[string]any{"close": 10.}, FieldInfo: none},
		{Values: map[string]any{"close": 10.}, FieldInfo: none},
		{Values: map[string]any{"close": 10.}},
	}
	field := func(id string) Operand { return Operand{Field: id} }
	growth := Condition{Op: "gt", Left: field("revenue_yoy"), Right: Operand{Value: 0.2}}
	price := func(over float64) Condition {
		return Condition{Op: "gt", Left: field("close"), Right: Operand{Value: over}}
	}
	eps := Condition{Op: "gt", Left: field("eps"), Right: Operand{Value: 1.}}
	group := func(op string, window, count int, children ...Condition) Condition {
		return Condition{Op: op, Window: window, Count: count, Children: children}
	}
	lagged, mean := growth, growth
	lagged.Left.Lag = 2
	mean.Left.Aggregate, mean.Left.Window = "mean", 2
	for name, tc := range map[string]struct {
		condition Condition
		at        int
		known     bool
		noBase    bool
	}{
		"with a growth":                  {growth, 1, true, false},
		"without one to work out":        {growth, 2, false, true},
		"missing":                        {growth, 4, false, false},
		"as the other side":              {Condition{Op: "lt", Left: Operand{Value: 0.2}, Right: field("revenue_yoy")}, 2, false, true},
		"beside another missing figure":  {Condition{Op: "gt", Left: field("revenue_yoy"), Right: field("eps")}, 2, false, false},
		"of two days before":             {lagged, 2, true, false},
		"of two days before, missing":    {lagged, 1, false, false},
		"a mean over it":                 {mean, 2, false, true},
		"a mean over a missing one":      {mean, 4, false, false},
		"crossing into it":               {Condition{Op: "cross_up", Left: field("revenue_yoy"), Right: Operand{Value: 0.2}}, 2, false, true},
		"all, the rest true":             {group("and", 0, 0, growth, price(5)), 2, false, true},
		"all, the rest missing":          {group("and", 0, 0, growth, eps), 2, false, true},
		"all, the rest false":            {group("and", 0, 0, growth, price(20)), 2, true, false},
		"all, missing":                   {group("and", 0, 0, growth, price(5)), 4, false, false},
		"any, the rest true":             {group("or", 0, 0, growth, price(5)), 2, true, false},
		"any, the rest false":            {group("or", 0, 0, growth, price(20)), 2, false, true},
		"any, the rest missing":          {group("or", 0, 0, growth, eps), 2, false, false},
		"not":                            {group("not", 0, 0, growth), 2, false, true},
		"not, missing":                   {group("not", 0, 0, growth), 4, false, false},
		"two days running":               {group("consecutive", 2, 0, growth), 2, false, true},
		"two days running, both missing": {group("consecutive", 2, 0, eps), 2, false, false},
		"one of two days, one missing":   {group("count", 2, 1, growth), 4, false, false},
		"one of two days, without one":   {group("count", 2, 1, growth), 3, false, true},
		"more days than there are":       {group("consecutive", 5, 0, growth), 2, false, false},
	} {
		if x := Evaluate(tc.condition, bars, tc.at); (x.Result != nil) != tc.known || x.NoBase != tc.noBase {
			t.Errorf("%s: %+v", name, x)
		}
	}
	if x := Evaluate(growth, bars, 2); x.Reason != growthAbsent || x.LeftInfo != nil {
		t.Error("why it has none", x)
	}
	// A confirmed day without trades in between is not the revenue's doing.
	bars[3].Gap = true
	if x := Evaluate(lagged, bars, 4); x.NoBase {
		t.Error("over a gap", x)
	}
}
