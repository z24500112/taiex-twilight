package industryflow

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"testing"
)

// Play, WithToday, Ranked and Streak give what the page shows: the file is
// written by web/scripts/industry-flow-fixture.mjs from the page's own code.
func TestPlayIsThePages(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/industry-flow-play.json")
	if err != nil {
		t.Fatal(err)
	}
	var kept struct {
		Day, Month    Flow
		Live, Settled Today
		Plays         []struct {
			Unit       string
			Range      int
			Live       string
			Industries []string
			Frames     []Moment
			Ranked     map[string][]string
			Streaks    map[string][][]int
		}
	}
	if err = json.Unmarshal(raw, &kept); err != nil {
		t.Fatal(err)
	}
	near := func(a, b *float64) bool {
		return a == nil && b == nil || a != nil && b != nil && math.Abs(*a-*b) <= 1e-9
	}
	flows := []Flow{kept.Day, kept.Day, kept.Month, WithToday(kept.Day, &kept.Live), WithToday(kept.Day, &kept.Settled)}
	if len(kept.Plays) != len(flows) {
		t.Fatal(len(kept.Plays))
	}
	compared := 0
	for n, want := range kept.Plays {
		flow := flows[n]
		got := Play(flow, want.Unit, want.Range, want.Live)
		if fmt.Sprint(flow.Industries) != fmt.Sprint(want.Industries) || len(got) != len(want.Frames) || len(got) == 0 {
			t.Fatal(n, flow.Industries, len(got), len(want.Frames))
		}
		for k, m := range got {
			w := want.Frames[k]
			if m.Date != w.Date || m.From != w.From || m.To != w.To || m.Live != w.Live || m.Partial != w.Partial || len(m.Points) != len(w.Points) {
				t.Fatalf("%d %d: %+v, want %+v", n, k, m, w)
			}
			for i, p := range m.Points {
				q := w.Points[i]
				if (p == nil) != (q == nil) {
					t.Fatal(n, k, i, p, q)
				}
				if p == nil {
					continue
				}
				compared++
				if !near(&p.Amount, &q.Amount) || !near(&p.Share, &q.Share) || !near(p.Delta, q.Delta) || !near(p.Move, q.Move) || !near(p.Foreign, q.Foreign) || !near(p.Trust, q.Trust) || !near(p.Inst, q.Inst) || !near(p.Broker, q.Broker) || p.Up != q.Up || p.Down != q.Down || p.Stocks != q.Stocks {
					t.Fatalf("%d %d %s:\n%+v\n%+v", n, k, flow.Industries[i], p, q)
				}
				for _, measure := range Measures {
					if s := Streak(got, k, i, measure); s != want.Streaks[measure][k][i] {
						t.Fatal(n, k, flow.Industries[i], measure, s, want.Streaks[measure][k][i])
					}
				}
			}
		}
		for _, measure := range Measures {
			last, names := got[len(got)-1], []string{}
			for _, i := range Ranked(flow.Industries, last, measure) {
				if Measured(last.Points[i], measure) != nil {
					names = append(names, flow.Industries[i])
				}
			}
			if fmt.Sprint(names) != fmt.Sprint(want.Ranked[measure]) {
				t.Fatal(n, measure, names, want.Ranked[measure])
			}
		}
	}
	if compared < 300 {
		t.Fatal("too little to compare", compared)
	}
}
