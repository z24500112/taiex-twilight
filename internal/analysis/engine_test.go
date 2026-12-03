package analysis

import (
	"fmt"
	"testing"
)

func completeDay(e, f, g float64) Day {
	return Day{Date: "2026-09-23", Metrics: Metrics{E: Ptr(e), F: Ptr(f), G: Ptr(g), M1: Ptr(.04), M5: Ptr(.03), M10: Ptr(.02), M20: Ptr(.01), TrustRatio: Ptr(0), TrustDays: Ptr(0), BrokerDays: Ptr(1)}}
}
func TestRulePriorityAndBoundaries(t *testing.T) {
	cases := []struct {
		name                       string
		e, f, g, previousE, g1, g2 float64
		want                       string
	}{
		{"hold before launch", .02, .10, .02, .03, .01, 0, "hold"},
		{"launch at equality", .01, .10, .01, .01, .01, .01, "launch"},
		{"below volume threshold", .01, .099999, .01, .01, .01, .01, "none"},
		{"improve at floor", 0, 0, .01, 0, .009, .008, "improve"},
		{"strict slope equality", 0, 0, .01, 0, .01, .008, "none"},
		{"negative pair", 0, -.01, -.01, 0, -.02, -.03, "bearish"},
		{"zero is not negative", 0, 0, -.01, 0, -.02, -.03, "none"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			days := []Day{completeDay(0, 0, tc.g2), completeDay(tc.previousE, 0, tc.g1), completeDay(tc.e, tc.f, tc.g)}
			got := Evaluate(days, 2, DefaultRules(), "stock")
			if got.ListSignal != tc.want {
				t.Fatalf("%s want %s", got.ListSignal, tc.want)
			}
		})
	}
}
func TestDirectionZeroAndTwoPercent(t *testing.T) {
	legacy := DefaultRules()
	legacy.DirectionBasis = ""
	for _, tc := range []struct {
		ratio float64
		want  string
	}{{0, "bullish"}, {.02, "bullish"}, {.019999, "neutral"}, {-.01, "neutral"}} {
		d := completeDay(0, 0, 0)
		d.Metrics.TrustRatio = Ptr(tc.ratio)
		got := Evaluate([]Day{d, d, d}, 2, legacy, "stock")
		if got.Direction != tc.want {
			t.Fatalf("ratio %g got %s", tc.ratio, got.Direction)
		}
	}
	d := completeDay(0, 0, 0)
	d.Metrics.M1 = Ptr(-.04)
	d.Metrics.M5 = Ptr(-.03)
	d.Metrics.M10 = Ptr(-.02)
	d.Metrics.M20 = Ptr(-.01)
	d.Metrics.BrokerDays = Ptr(-3)
	d.Metrics.TrustDays = Ptr(-2)
	d.Metrics.TrustRatio = Ptr(-.02)
	if got := Evaluate([]Day{d, d, d}, 2, legacy, "stock"); got.Direction != "bearish" {
		t.Fatal(got)
	}
}
func TestMissingIsNotZeroAndETF(t *testing.T) {
	days := []Day{completeDay(0, 0, 0), completeDay(0, 0, 0), completeDay(0, 0, 0)}
	days[1].Metrics.G = nil
	rules := DefaultRules()
	rules.DirectionBasis = ""
	if r := Evaluate(days, 2, rules, "stock"); r.ListSignal != "insufficient" || r.Status != "partial" {
		t.Fatal(r)
	}
	days[1] = completeDay(0, 0, 0)
	if r := Evaluate(days, 2, DefaultRules(), "stock"); r.ListSignal != "none" {
		t.Fatal(r)
	}
	if r := Evaluate(days, 2, DefaultRules(), "etf"); r.Status != "not_applicable" {
		t.Fatal(r)
	}
	if r := Evaluate(days, 0, DefaultRules(), "stock"); r.ListSignal != "insufficient" {
		t.Fatal(r)
	}
}

func TestShortDirectionOnlySwitchesBrokerWindows(t *testing.T) {
	rules := DefaultRules()
	day := completeDay(.02, .11, .02)
	m := &day.Metrics
	m.M1, m.M5, m.M10, m.M20 = Ptr(-.04), Ptr(-.03), Ptr(-.02), Ptr(-.01)
	m.BrokerLots1, m.BrokerLots5, m.BrokerLots10, m.BrokerLots20 = Ptr(80), Ptr(50), Ptr(30), Ptr(10)
	check := func(want string) {
		t.Helper()
		got := Evaluate([]Day{day, day, day}, 2, rules, "stock")
		if got.Direction != want || got.ListSignal != "launch" {
			t.Fatalf("got %s/%s, want %s/launch", got.Direction, got.ListSignal, want)
		}
	}
	for _, tc := range []struct {
		ratio float64
		want  string
	}{{0, "bullish"}, {.01999, "neutral"}, {.02, "bullish"}} {
		m.TrustRatio = Ptr(tc.ratio)
		check(tc.want)
	}
	rules.DirectionTrustMin = .03
	check("neutral")
	m.TrustRatio = Ptr(-.01)
	m.BrokerLots1, m.BrokerLots5, m.BrokerLots10, m.BrokerLots20 = Ptr(-80), Ptr(-50), Ptr(-30), Ptr(-10)
	m.TrustDays, m.BrokerDays = Ptr(-1), Ptr(-1)
	check("bearish")
	m.BrokerLots5 = m.BrokerLots1
	check("neutral")
	m.BrokerLots20 = nil
	check("insufficient")
}
func TestRollingWeightedRatiosHistoricalSharesAndGap(t *testing.T) {
	days := []Day{}
	for i := 0; i < 25; i++ {
		days = append(days, Day{Date: fmt.Sprintf("2026-09-%02d", i+1), Volume: Ptr(100 + float64(i)), TrustNet: Ptr(10), BrokerNet: Ptr(5), Shares: Ptr(10000)})
	}
	days[24].Shares = Ptr(20000)
	out := Derive(days)
	if *out[24].Metrics.E != 50./20000 {
		t.Fatal("uses wrong share count")
	}
	if *out[24].Metrics.M5 != 25./(120+121+122+123+124) {
		t.Fatal("must divide rolling sums, not average daily ratios")
	}
	if *out[24].Metrics.F != 30./(122+123+124) {
		t.Fatal("three day ratio")
	}
	if *out[24].Metrics.BrokerDays != 25 {
		t.Fatal("streak")
	}
	days[23].BrokerNet = nil
	out = Derive(days)
	if out[24].Metrics.M5 != nil || out[24].Metrics.G != nil {
		t.Fatal("missing session was skipped")
	}
}
func TestTrendPowerQueryParity(t *testing.T) {
	days := []Day{}
	for _, v := range []float64{.01, .02, .03, .04, .05} {
		days = append(days, Day{Metrics: Metrics{TrustRatio: Ptr(v)}})
	}
	got := ImportedTrend(days)
	if *got[4].Metrics.TrustTrend != 5 {
		t.Fatal("increasing should be five")
	}
	days[4].Metrics.TrustRatio = Ptr(.04)
	got = ImportedTrend(days)
	if *got[4].Metrics.TrustTrend != 0 {
		t.Fatal("flat is zero")
	}
}
