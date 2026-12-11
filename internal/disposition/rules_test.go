package disposition

import (
	"math"
	"reflect"
	"testing"
)

// 力特 3051, 2026-12-01..12-11 (closes as on the exchange).
var liteCloses = []float64{17.5, 17, 17.45, 19.15, 20.4, 22.4, 23.95, 24.6, 23.9}

func liteChanges() []float64 {
	out := []float64{math.NaN()}
	for i := 1; i < len(liteCloses); i++ {
		out = append(out, math.Round((liteCloses[i]-liteCloses[i-1])*100)/100)
	}
	return out
}

func TestDailyPercentsAddUpAsAnnounced(t *testing.T) {
	ch := liteChanges()
	six := func(end int) float64 {
		s := 0.0
		for i := end - 5; i <= end; i++ {
			s += DailyPercent(liteCloses[i], ch[i])
		}
		return math.Round(s*100) / 100
	}
	// 12/09, 12/10, 12/11 as announced: 32.76%, 38.32%, 32.84%.
	for end, want := range map[int]float64{6: 32.76, 7: 38.32, 8: 32.84} {
		if got := six(end); got != want {
			t.Errorf("day %d: %.2f, want %.2f", end, got, want)
		}
	}
}

func TestCountingRoutes(t *testing.T) {
	// 力特: 第三、四款 on 12/08, 第一款 on 12/09 and 12/10.
	days := []Day{{}, {}, {}, {}, {}, {Counted: true}, {Counted: true, First: true}, {Counted: true, First: true}}
	routes, first := Next(days, 7, 0)
	if !reflect.DeepEqual(routes, []string{RouteFirst3}) || !first {
		t.Fatalf("one more 第一款 on 12/11 completes three days: %v %v", routes, first)
	}
	if got := Triggered(Count(append(days, Day{Counted: true, First: true}), 8, 0)); !reflect.DeepEqual(got, []string{RouteFirst3}) {
		t.Fatal(got)
	}
	// Four counted days running: any counted one completes five.
	run := []Day{{Counted: true}, {Counted: true}, {Counted: true}, {Counted: true}}
	if routes, first := Next(run, 3, 0); !reflect.DeepEqual(routes, []string{RouteRun5}) || first {
		t.Fatal(routes, first)
	}
	// Five of the last nine days, not running.
	ten := []Day{{Counted: true}, {}, {Counted: true}, {}, {Counted: true}, {}, {Counted: true}, {}, {Counted: true}}
	if routes, _ := Next(ten, 8, 0); !reflect.DeepEqual(routes, []string{RouteTen6}) {
		t.Fatal(routes)
	}
	// Eleven of the last 29: the thirty-day route.
	var thirty []Day
	for i := range 29 {
		thirty = append(thirty, Day{Counted: i%3 == 0 || i == 28})
	}
	if routes, _ := Next(thirty, 28, 0); !reflect.DeepEqual(routes, []string{RouteThirty12}) {
		t.Fatal(routes, Count(thirty, 28, 0))
	}
	// Days used by an earlier disposition are left out.
	if routes, _ := Next(run, 3, 2); routes != nil {
		t.Fatal(routes)
	}
	// 第九～十三款 alone never count.
	if routes, _ := Next([]Day{{Clause13: true}, {Clause13: true}}, 1, 0); routes != nil {
		t.Fatal(routes)
	}
}

func TestLimitsAndPrices(t *testing.T) {
	for _, c := range []struct {
		ref, up, down float64
		etf           bool
	}{{24.6, 27.05, 22.15, false}, {100, 110, 90, false}, {9.5, 10.45, 8.55, false}, {505, 555, 454.5, false}, {48, 52.8, 43.2, true}, {1000, 1100, 900, false}} {
		if up, down := Limits(c.ref, c.etf); up != c.up || down != c.down {
			t.Errorf("%v: %v %v", c.ref, up, down)
		}
	}
	// A rise past 3% from 24.6: 25.35 cuts to 3.04%; 25.30 is 2.84%.
	if p, ok := PriceFor(24.6, 3, true, false); p != 25.35 || !ok {
		t.Fatal(p, ok)
	}
	// Past -3.68% (a fall of at most 3.65% counts): 23.70.
	if p, ok := PriceFor(24.6, -3.68, true, false); p != 23.7 || !ok {
		t.Fatal(p, ok)
	}
	if _, ok := PriceFor(24.6, 12, true, false); ok {
		t.Fatal("beyond the limit")
	}
	if p, ok := PriceFor(24.6, -5, false, false); p != 23.35 || !ok {
		t.Fatal(p, ok)
	}
}

func TestThresholdsOfLiteOnDecember10(t *testing.T) {
	ch := liteChanges()
	in := Input{Market: "twse", Closes: liteCloses[:8], Changes: ch[:8], Issued: 136_000_000,
		MarketFive: math.NaN(), CategoryFive: math.NaN(), ShortMargin: math.NaN(), MarginUse: math.NaN(), ShortUse: math.NaN(), ShortMarginMin: math.NaN(), NeedsFirst: true}
	in.Volumes = []float64{239061, 274452, 207747, 846687, 9582032, 13967096, 15650955, 17190983}
	th := Compute(in)
	if th.Five != 35.68 || th.Reference != 24.6 || th.LimitUp != 27.05 {
		t.Fatalf("%+v", th)
	}
	if th.Easiest == nil || th.Easiest.Clause != 1 || !th.Easiest.Up || th.Easiest.Price != 23.7 || th.Distance != 0 {
		t.Fatalf("a close of 23.70 or more on 12/11 announces 第一款 again: %+v", th.Easiest)
	}
	for _, o := range th.Options {
		if o.Clause == 4 && (o.Counts || o.Note == "") {
			t.Fatal("the three-day route takes 第一款 only", o)
		}
		if o.Clause == 1 && !o.Up && o.Reachable {
			t.Fatal("no fall within the limit takes six days below -32%", o)
		}
	}
	// With the market five points up the gap of 20 raises the bar to 25%
	// over five days less 35.68: still a fall of up to 3.65% counts? No:
	// max(32, 5+20)=32, unchanged.
	in.MarketFive = 5
	if th2 := Compute(in); th2.Easiest.Price != 23.7 {
		t.Fatal(th2.Easiest)
	}
	in.MarketFive = 15 // 15+20 = 35 > 32
	if th2 := Compute(in); th2.Easiest.Price <= 23.7 {
		t.Fatal(th2.Easiest)
	}
}

func TestShortMarginAndVolumeOptions(t *testing.T) {
	closes := make([]float64, 61)
	vols := make([]float64, 61)
	for i := range closes {
		closes[i] = 100
		vols[i] = 1_000_000
	}
	in := Input{Market: "tpex", Closes: closes, Volumes: vols, Issued: 50_000_000, MarketFive: math.NaN(), CategoryFive: math.NaN(),
		ShortMargin: 12, MarginUse: 22, ShortUse: 11, ShortMarginMin: 2}
	th := Compute(in)
	var seven, three *Option
	for i := range th.Options {
		o := &th.Options[i]
		if o.Clause == 7 && o.Up {
			seven = o
		}
		if o.Clause == 3 && o.Up {
			three = o
		}
	}
	if seven == nil || seven.Met == nil || !*seven.Met || seven.Reachable {
		t.Fatalf("TPEx 第七款 needs 27%% over six days, beyond one day's limit: %+v", seven)
	}
	if three == nil || three.Lots != 5000 {
		t.Fatalf("five times the 60-day average: %+v", three)
	}
	if th.Easiest != nil {
		t.Fatalf("nothing within reach: %+v", th.Easiest)
	}
}

// 4174 had 第一款 on 2026-11-12, 11-16 and 11-17 and did not trade on 11-13:
// three days running for its disposition announced on 11-17.
func TestASuspendedDayNeitherCountsNorBreaks(t *testing.T) {
	first := Day{Counted: true, First: true}
	days := []Day{first, {}, first, first}
	traded := []bool{true, false, true, true}
	kept, at := Compress(days, traded)
	if len(kept) != 3 || !reflect.DeepEqual(at, []int{0, 0, 1, 2}) {
		t.Fatal(kept, at)
	}
	if got := Triggered(Count(kept, at[3], 0)); !reflect.DeepEqual(got, []string{RouteFirst3}) {
		t.Fatal(got)
	}
	if got := Triggered(Count(days, 3, 0)); got != nil {
		t.Fatal("over the market's days the run breaks", got)
	}
	// A day with an announcement stays even without a trade on file.
	if kept, _ := Compress([]Day{first, first}, []bool{false, true}); len(kept) != 2 {
		t.Fatal(kept)
	}
}
