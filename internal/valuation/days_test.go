package valuation

import (
	"math"
	"testing"
)

func TestTargetChange(t *testing.T) {
	target := func(date string, v float64) SurveyRow { return SurveyRow{Date: date, Kind: "target", Target: &v} }
	eps := SurveyRow{Date: "2026-12-20", Kind: "eps"}
	for name, c := range map[string]struct {
		surveys []SurveyRow // newest first
		splits  []string
		want    float64
	}{
		"against the last one before the 90 days":     {[]SurveyRow{eps, target("2026-12-10", 120), target("2026-11-01", 110), target("2026-09-01", 100), target("2026-06-01", 80)}, nil, 0.2},
		"against the first since, without an earlier": {[]SurveyRow{target("2026-12-10", 120), target("2026-11-01", 110), target("2026-10-05", 96)}, nil, 0.25},
		"an old target":           {[]SurveyRow{target("2026-09-01", 100), target("2026-06-01", 80)}, nil, math.NaN()},
		"a single target":         {[]SurveyRow{target("2026-12-10", 120)}, nil, math.NaN()},
		"no target":               {[]SurveyRow{eps}, nil, math.NaN()},
		"cut from a higher price": {[]SurveyRow{target("2026-12-10", 90), target("2026-09-20", 100)}, nil, -0.1},
		"only a year-old one":     {[]SurveyRow{target("2026-11-12", 150), target("2026-10-09", 150), target("2025-11-13", 42)}, nil, 0},
		"across a split":          {[]SurveyRow{target("2026-12-10", 30), target("2026-09-20", 100)}, []string{"2026-11-02"}, math.NaN()},
		"after a split":           {[]SurveyRow{target("2026-12-10", 30), target("2026-11-20", 25)}, []string{"2026-11-02"}, 0.2},
	} {
		got := targetChange(c.surveys, c.splits, "2026-12-21")
		if (got == nil) != math.IsNaN(c.want) || got != nil && math.Abs(*got-c.want) > 1e-12 {
			t.Fatalf("%s: %v", name, got)
		}
	}
}

func TestSummarize(t *testing.T) {
	c := (made{months: 3, from: 2021, to: "2026-09-30", revenue: func(int) float64 { return 2e8 }, margin: 0.25, pb: 2}).company()
	r := Build(c, "2026-12-21")
	d := c.Summarize(r)
	if d.Discount == nil || math.Abs(*d.Discount-(1-r.Close/r.Range.Mid)) > 1e-12 || d.Character != r.Character.ID || d.Source != "site" {
		t.Fatalf("%+v", d)
	}
	// The river's place agrees with the quartiles of the same weeks.
	m := r.PE
	if d.River == nil || *d.River < 0 || *d.River > 1 || (*m.Current < m.Multiples.Low) != (*d.River < 0.25) || (*m.Current > m.Multiples.High) != (*d.River > 0.75) {
		t.Fatal(*d.River, *m.Current, m.Multiples)
	}
	if d.Growth == nil || math.Abs(*d.Growth) > 0.01 || d.Return == nil {
		t.Fatal("steady earnings do not grow", d.Growth, d.Return)
	}
	// Losses have no multiple, no growth and still a book value.
	loss := (made{months: 3, from: 2021, to: "2026-09-30", revenue: func(int) float64 { return 2e8 }, margin: -0.1, pb: 1.2}).company()
	if d = loss.Summarize(Build(loss, "2026-12-21")); d.River != nil || d.Growth != nil || d.Discount == nil {
		t.Fatalf("%+v", d)
	}
	if d = (&Company{}).Summarize(Build(&Company{}, "2026-12-21")); d.Discount != nil || d.River != nil || d.Growth != nil || d.Return != nil || d.Target != nil {
		t.Fatalf("%+v", d)
	}
}
