package disposition

import (
	"math"
	"testing"
)

// 佳大 2033 on 2026-12-17: graded 高 by v1 because its 90-day 第二款 counted
// even at the limit-down close; it fell 5.99% on 12/18 and the TWSE did not
// list it, as it lists 第二款 on a rise only.
func jiaDa() Thresholds {
	t := Thresholds{Reference: 73.5, LimitUp: 80.8, LimitDown: 66.2, Five: 5.98, Lots: 1180, Options: []Option{
		{Clause: 1, Up: true, Price: 92.7, Percent: 26.12, Counts: true},
		{Clause: 3, Up: true, Price: 87.5, Percent: 19.05, Counts: true, Lots: 15141},
		{Clause: 1, Up: false, Price: 45.55, Percent: -38.03, Counts: true},
		{Clause: 2, Up: true, Window: 30, Price: 139.5, Percent: 89.8, Counts: true, Note: "未計與大盤的差幅"},
		{Clause: 2, Up: true, Window: 60, Price: 78.1, Percent: 6.26, Counts: true, Reachable: true, Note: "未計與大盤的差幅"},
		{Clause: 2, Up: true, Window: 90, Price: 66.2, Percent: -9.93, Counts: true, Reachable: true, Note: "未計與大盤的差幅"},
	}}
	t.pick()
	return t
}

func TestSecondClauseNeedsARise(t *testing.T) {
	th := jiaDa()
	if th.Easiest == nil || th.Easiest.Window != 90 || th.Distance != 0 {
		t.Fatalf("v1 reads the 90-day 第二款 as counting at any close: %+v", th.Easiest)
	}
	up, down := 120.0, -80.0
	ev := Evidence{Percent: 6.06, MainNet: &up}
	ev.Aligned = aligned(th, ev)
	v1, _ := ByID("v1")
	v2, _ := ByID("v2")
	if got := v1.Grade(th, ev); got != "高" {
		t.Fatal("v1", got)
	}
	t2, ev2, level := v2.Apply(th, ev)
	if t2.Easiest == nil || t2.Easiest.Clause != 2 || t2.Easiest.Window != 90 || t2.Easiest.Price != 73.6 || t2.Easiest.Percent != 0.14 || t2.Distance != 0.14 {
		t.Fatalf("v2 needs a close of 73.60 (one tick up): %+v %v", t2.Easiest, t2.Distance)
	}
	if !ev2.Aligned || level != "高" {
		t.Fatal("a rise with the main brokers buying stays 高 within 3%", ev2.Aligned, level)
	}
	// The shared options are left as they were for the other versions.
	if th.Options[5].Price != 66.2 || th.Easiest.Price != 66.2 {
		t.Fatal("v2 changed the shared thresholds", th.Options[5], th.Easiest)
	}
	// With the main brokers selling the move is not aligned: 中.
	ev.MainNet = &down
	ev.Aligned = aligned(th, ev)
	if _, ev2, level = v2.Apply(th, ev); ev2.Aligned || level != "中" {
		t.Fatal("not aligned", ev2.Aligned, level)
	}
	if v1.Grade(th, ev) != "高" {
		t.Fatal("v1 is unchanged")
	}
}

// A 第二款 that already needs a rise, and the other clauses, are left alone.
func TestSecondClauseRiseLeavesOtherOptions(t *testing.T) {
	th := Thresholds{Reference: 24.6, LimitUp: 27.05, LimitDown: 22.15, Lots: 17191, Options: []Option{
		{Clause: 1, Up: true, Price: 23.7, Percent: -3.65, Counts: true, Reachable: true},
		{Clause: 2, Up: true, Window: 60, Price: 25.5, Percent: 3.66, Counts: true, Reachable: true},
	}}
	th.pick()
	v2, _ := ByID("v2")
	t2, _, level := v2.Apply(th, Evidence{})
	if t2.Easiest == nil || t2.Easiest.Clause != 1 || t2.Distance != 0 || level != "高" {
		t.Fatalf("第一款 counts on a fall: %+v %v %s", t2.Easiest, t2.Distance, level)
	}
	if t2.Options[1].Price != 25.5 || t2.Options[1].Note != "" {
		t.Fatal(t2.Options[1])
	}
	// No options at all: 低 under both.
	empty := Thresholds{Reference: 10, Distance: math.NaN()}
	if _, _, level = v2.Apply(empty, Evidence{}); level != "低" {
		t.Fatal(level)
	}
	if Default().ID != "v3" {
		t.Fatal(Default().ID)
	}
}

// The 第一款 of 115/12/18 (35 %, 30 % over the market and the category, no
// 起迄 spread) on 全景軟體 8272 at the close of 2026-12-24, 221.5 with 40.14 %
// over the five days the next window shares. v2 had it count at 199.5, almost
// limit down; it closed at 207.5 with 33.82 % and the TPEx did not list it.
func TestFirstClauseOfDecember2026(t *testing.T) {
	in := Input{Market: "tpex", Closes: []float64{151, 166, 182.5, 200.5, 220.5, 221.5}, Changes: []float64{13.5, 15, 16.5, 18, 20, 1},
		Volumes: make([]float64, 60), MarketFive: 4, CategoryFive: 9, PE: 49, NeedsFirst: true,
		ShortMargin: math.NaN(), MarginUse: math.NaN(), ShortUse: math.NaN(), ShortMarginMin: math.NaN()}
	first := func(th Thresholds, up bool) Option {
		for _, o := range th.Options {
			if o.Clause == 1 && o.Up == up {
				return o
			}
		}
		t.Fatal("no 第一款")
		return Option{}
	}
	row := Row{Market: "tpex", Thresholds: Compute(in), input: &in}
	v2, _ := ByID("v2")
	v3, _ := ByID("v3")
	old, _ := v2.read(row, "2026-12-24")
	now, _ := v3.read(row, "2026-12-24")
	before, _ := v3.read(row, "2026-12-16")
	// 39 % (9 over the category and 30 more) less 40.14: a fall of 1.14 %.
	if o := first(now, true); o.Price != 219 || o.Percent != -1.13 || !o.Reachable {
		t.Fatalf("v3: %+v", o)
	}
	if o := first(old, true); o.Price != 199.5 || !o.Reachable {
		t.Fatalf("v2: %+v", o)
	}
	if o := first(before, true); o != first(old, true) {
		t.Fatalf("the rules of the day: %+v", o)
	}
	// A category up as much as the market needs 35 %, not a gap.
	in.CategoryFive = 1
	if o := first(ComputeBy(in, RulesAfter("tpex", "2026-12-24")), true); o.Price != 210.5 || o.Percent != -4.97 {
		t.Fatalf("35 %%: %+v", o)
	}
	// A P/E below 0 or of 60 and more is not measured against the category: 神準
	// 3558, at 62.92, was listed on 12-23 with 26.7 % over it.
	in.CategoryFive = 20
	for pe, want := range map[float64]float64{49: 243.5, 59.99: 243.5, 60: 210.5, 0: 210.5} {
		in.PE = pe
		if o := first(ComputeBy(in, RulesAfter("tpex", "2026-12-24")), true); o.Price != want {
			t.Fatalf("P/E %v: %+v", pe, o)
		}
		if o := first(Compute(in), true); o.Price != first(Compute(Input{Market: "tpex", Closes: in.Closes, Changes: in.Changes, MarketFive: 4, CategoryFive: 20}), true).Price {
			t.Fatalf("v1 and v2 read the P/E: %+v", o)
		}
	}
	in.CategoryFive, in.PE, in.Issued = 9, 49, 18997755
	// The other clauses of the TPEx became the TWSE's: 第四款 needs 10 % of the
	// shares, not 5, and with 第三款 25 %, not 27; 第三款 500 lots, not 300.
	other := func(th Thresholds, clause int) Option {
		for _, o := range th.Options {
			if o.Clause == clause && o.Up {
				return o
			}
		}
		return Option{}
	}
	was, is, then := Compute(in), ComputeBy(in, RulesAfter("tpex", "2026-12-24")), ComputeBy(in, RulesAfter("tpex", "2026-12-16"))
	if a, b := other(was, 4), other(is, 4); a.Lots != 950 || b.Lots != 1900 {
		t.Fatalf("第四款: %+v %+v", a, b)
	}
	if other(was, 3).Lots != 0 || other(then, 3).Lots != 300 || other(is, 3).Lots != 500 {
		t.Fatalf("第三款: %+v %+v %+v", other(was, 3), other(then, 3), other(is, 3))
	}
	// The lower change with a spread in TWD is gone: 7765 on 2026-12-16 closed
	// at 461 and needed 25 % and 50 TWD.
	twse := in
	twse.Market, twse.CategoryFive, twse.Issued = "twse", 4, 0
	twse.Closes, twse.Changes = []float64{400, 420, 440, 460, 480, 500}, []float64{5, 20, 20, 20, 20, 20}
	low, high := first(Compute(twse), true), first(ComputeBy(twse, RulesAfter("twse", "2026-12-24")), true)
	if !(low.Price == 511 && high.Price > low.Price+30) {
		t.Fatalf("起迄價差: %+v %+v", low, high)
	}
	if r, was := RulesAfter("tpex", "2026-12-16"), Markets["tpex"]; r.First != was.First || r.FirstLow != was.FirstLow || r.Turnover != 5 || r.Long != was.Long || r.FirstGap != 0 {
		t.Fatal(r)
	}
	if a, b := RulesAfter("tpex", Rules2026From), RulesAfter("twse", Rules2026From); a != b || a.First != 35 || a.FirstGap != 30 || a.Gap != 20 || a.Six != 25 || a.Turnover != 10 || a.Long != [3]float64{100, 130, 160} ||
		Markets["tpex"].First != 30 || Markets["tpex"].Turnover != 5 {
		t.Fatal(a, b)
	}
}

func TestRoomGrade(t *testing.T) {
	v3, _ := ByID("v3")
	yes, no := true, false
	up := func(clause int, percent float64) Option {
		return Option{Clause: clause, Up: true, Price: 100 + percent, Percent: percent, Counts: true, Reachable: true}
	}
	with := func(o Option, f func(*Option)) Option { f(&o); return o }
	for _, c := range []struct {
		name    string
		options []Option
		percent float64
		buyers  float64
		want    string
		clause  int
	}{
		{"a fall of 8 % still counts", []Option{up(1, -8)}, 1, 0, "高", 1},
		{"4 % exactly", []Option{up(1, -4)}, 1, 0, "高", 1},
		{"less than 4 %", []Option{up(1, -3.99)}, 1, 0, "中", 1},
		{"the widest of two is shown", []Option{up(1, -2), up(4, -6)}, 1, 0, "高", 4},
		{"第三款 waits for the volume", []Option{up(1, 5), up(3, -9)}, 1, 0, "中", 3},
		{"a volume not reached today", []Option{up(1, 5), with(up(4, -9), func(o *Option) { o.Lots = 5000 })}, 1, 0, "低", 1},
		{"第七款 known not to be met", []Option{up(1, 5), with(up(7, -9), func(o *Option) { o.Met = &no })}, 1, 0, "低", 1},
		{"第七款 met", []Option{up(1, 5), with(up(7, -9), func(o *Option) { o.Met = &yes })}, 1, 0, "高", 7},
		{"only 第一款 counts", []Option{up(1, 5), with(up(4, -9), func(o *Option) { o.Counts = false })}, 1, 0, "低", 1},
		{"a fall that a rise of 5 % does not undo", []Option{with(up(1, 5), func(o *Option) { o.Up = false })}, -1, 0, "高", 1},
		{"needs 2 %, bought", []Option{up(1, 2)}, 1, 50, "中", 1},
		{"needs 2 %, sold", []Option{up(1, 2)}, 1, -50, "低", 1},
		{"needs 4 %, bought", []Option{up(1, 4)}, 1, 50, "低", 1},
	} {
		th := Thresholds{Reference: 100, LimitUp: 110, LimitDown: 90, Lots: 1000, Options: c.options}
		th.pick()
		ev := Evidence{Percent: c.percent, MainNet: &c.buyers}
		ev.Aligned = aligned(th, ev)
		got, _, level := v3.Apply(th, ev)
		if level != c.want || got.Easiest == nil || got.Easiest.Clause != c.clause {
			t.Errorf("%s: %s, %+v", c.name, level, got.Easiest)
		}
	}
	if _, _, level := v3.Apply(Thresholds{Distance: math.NaN()}, Evidence{}); level != "低" {
		t.Error(level)
	}
}
