package research

import (
	"encoding/json"
	"math/rand"
	"strings"
	"testing"
)

func over(field string, v float64) Condition {
	return Condition{Op: "gte", Left: Operand{Field: field}, Right: Operand{Value: v}}
}

// saved is an explanation as the database gives it back.
func saved(t *testing.T, c Condition, values map[string]any) Explanation {
	t.Helper()
	raw, err := json.Marshal(Evaluate(c, []Bar{{Values: values}}, 0))
	if err != nil {
		t.Fatal(err)
	}
	var x Explanation
	if err = json.Unmarshal(raw, &x); err != nil {
		t.Fatal(err)
	}
	return x
}

func TestAnalyzeConditions(t *testing.T) {
	and := func(c ...Condition) Condition { return Condition{Op: "and", Children: c} }
	or := func(c ...Condition) Condition { return Condition{Op: "or", Children: c} }
	// G2 and G3 of the white paper share 量比 ≥ 3; the second set reads 投信 too.
	g2, g3 := and(over("volume", 3), over("trust", .02)), and(over("volume", 3), over("trust", .01))
	second := and(over("close", 10), over("trust", .05))
	d := Definition{HoldDays: 5, Sets: []ConditionSet{{Name: "籌碼", Entry: and(or(g2, g3))}, {Entry: second}}}
	profit := func(v float64) *float64 { return &v }
	entry := d.Sets[0].Entry
	steps := []Step{
		{Trades: []Trade{
			{Symbol: "1", Side: "buy", Key: "d1", Evidence: saved(t, entry, map[string]any{"volume": 4., "trust": .015})},
			{Symbol: "2", Side: "buy", Key: "d1", Evidence: saved(t, entry, map[string]any{"volume": 5., "trust": .03})},
		}},
		{Trades: []Trade{
			{Symbol: "1", Side: "buy", Key: "d2", Add: true},
			{Symbol: "3", Side: "buy", Key: "d2", Set: 1, Evidence: saved(t, second, map[string]any{"close": 20., "trust": .06})},
			{Symbol: "4", Side: "buy", Key: "d2", Evidence: saved(t, entry, map[string]any{"volume": nil, "trust": .03})},
		}},
		{Trades: []Trade{{Symbol: "2", Side: "sell", Key: "d3", Profit: profit(1)}, {Symbol: "3", Side: "sell", Key: "d3", Profit: profit(-1)}, {Symbol: "1", Side: "sell", Key: "d3", Profit: profit(0)}}},
	}
	a := analyzeConditions(d, steps, map[string]Position{"4": {EntryKey: "d2"}, "5": {EntryKey: "d0"}})
	fields := []string{}
	for _, x := range a.Terms {
		raw, _ := json.Marshal(x.Condition.Right.Value)
		fields = append(fields, x.Condition.Left.Field+string(raw))
	}
	if got := strings.Join(fields, " "); got != "volume3 trust0.02 trust0.01 close10 trust0.05" {
		t.Fatal(got)
	}
	if len(a.Groups) != 4 || !a.Groups[0].Root || a.Groups[0].Name != "籌碼" || a.Groups[0].Condition.Op != "or" || a.Groups[1].Parent != 0 || a.Groups[2].Parent != 0 || a.Groups[3].Name != "第 2 套" {
		t.Fatalf("%+v", a.Groups)
	}
	if len(a.Operands) != 3 {
		t.Fatalf("%+v", a.Operands)
	}
	want := []struct {
		symbol, terms, groups string
		trip, open            int
	}{
		{"2", "111-0", "1110", 0, -1},
		// Of the other set: 投信 is known, so what it decides is; 量比 is not.
		{"3", "-1111", "---1", 1, -1},
		{"1", "101-0", "1010", 2, -1},
		{"5", "-----", "----", -1, 0},
		{"4", "?11-0", "???0", -1, 1},
	}
	if len(a.Entries) != len(want) {
		t.Fatalf("%+v", a.Entries)
	}
	for i, w := range want {
		e := a.Entries[i]
		if e.Symbol != w.symbol || e.Terms != w.terms || e.Groups != w.groups || e.Trip != w.trip || e.Open != w.open {
			t.Errorf("%d: %+v, want %+v", i, e, w)
		}
	}
	if v := a.Entries[1].Values; v[0] != nil || *v[1] != .06 || *v[2] != 20 {
		t.Fatal(v)
	}
}

// Judged from the values of the day, a condition comes out as the engine
// evaluates it, wherever it can be told at all.
func TestJudgeAgreesWithEvaluate(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	fields := []string{"a", "b", "c"}
	var random func(depth int) Condition
	random = func(depth int) Condition {
		if depth > 0 && r.Intn(3) > 0 {
			if r.Intn(5) == 0 {
				return Condition{Op: "not", Children: []Condition{random(depth - 1)}}
			}
			c := Condition{Op: []string{"and", "or"}[r.Intn(2)]}
			for range 1 + r.Intn(3) {
				c.Children = append(c.Children, random(depth-1))
			}
			return c
		}
		upper := float64(r.Intn(4))
		c := Condition{Op: []string{"gt", "gte", "lt", "lte", "eq", "neq", "between"}[r.Intn(7)], Left: Operand{Field: fields[r.Intn(3)]}, Right: Operand{Value: float64(r.Intn(4))}, Upper: &upper}
		if r.Intn(4) == 0 {
			c.Right = Operand{Field: fields[r.Intn(3)]}
		}
		return c
	}
	told := 0
	for range 20000 {
		values := map[string]any{}
		for _, f := range fields {
			if r.Intn(8) > 0 {
				values[f] = float64(r.Intn(4))
			}
		}
		read, asked := random(3), random(3)
		seen := entryEvidence{results: map[string]byte{}, values: map[string]any{}}
		seen.read(read, saved(t, read, values))
		got := seen.judge(asked)
		if got == notJudged {
			continue
		}
		told++
		want := byte(judgedMissing)
		if x := Evaluate(asked, []Bar{{Values: values}}, 0); x.Result != nil {
			want = judgedFalse
			if *x.Result {
				want = judgedTrue
			}
		}
		if got != want {
			t.Fatalf("%c, want %c: %+v of %+v", got, want, asked, values)
		}
	}
	if told < 5000 {
		t.Fatal("too few were told", told)
	}
}
