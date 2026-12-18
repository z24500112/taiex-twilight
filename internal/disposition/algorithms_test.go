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
	if Default().ID != "v2" {
		t.Fatal(Default().ID)
	}
}
