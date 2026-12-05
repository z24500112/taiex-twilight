package research

import (
	"math"
	"testing"
)

// The Bollinger position maps the middle band to 0 and the upper and lower
// bands to 10 and -10; the month line's slope is today's 20-bar average over
// yesterday's, minus one.
func TestBollingerPositionAndMonthLineSlope(t *testing.T) {
	bars := []Bar{}
	for i := 0; i < 22; i++ {
		bars = append(bars, testBar("2026-01-02", float64(i+1)))
	}
	Technical(bars, DefaultDefinition())
	if bars[18].Values["boll_position"] != nil || bars[19].Values["boll_position"] == nil {
		t.Fatal("position warm-up")
	}
	if bars[19].Values["ma20_slope"] != nil || bars[20].Values["ma20_slope"] == nil {
		t.Fatal("slope warm-up")
	}
	// Closes 1..20: middle 10.5, standard deviation sqrt(33.25), close 20.
	want := (20 - 10.5) / (2 * math.Sqrt(33.25)) * 10
	if got := number(bars[19].Values["boll_position"]); math.Abs(got-want) > 1e-10 {
		t.Fatalf("position %v, want %v", got, want)
	}
	// Closes 2..21 average 11.5 against 10.5 the bar before.
	if got := number(bars[20].Values["ma20_slope"]); math.Abs(got-(11.5/10.5-1)) > 1e-12 {
		t.Fatalf("slope %v", got)
	}
	// On the bands and outside them.
	for _, want := range []float64{10, -10, 20} {
		bars := []Bar{}
		for i := 0; i < 19; i++ {
			bars = append(bars, testBar("2026-01-02", 100+float64(i%2)*2-1))
		}
		// The close moves the bands too: search for the close at the position.
		lo, hi := 1., 1000.
		for range 200 {
			mid := (lo + hi) / 2
			b := append(append([]Bar{}, bars...), testBar("2026-01-02", mid))
			Technical(b, DefaultDefinition())
			if number(b[19].Values["boll_position"]) < want {
				lo = mid
			} else {
				hi = mid
			}
		}
		b := append(append([]Bar{}, bars...), testBar("2026-01-02", lo))
		Technical(b, DefaultDefinition())
		mid, upper, lower := number(b[19].Values["boll_middle"]), number(b[19].Values["boll_upper"]), number(b[19].Values["boll_lower"])
		edge := map[float64]float64{10: upper, -10: lower, 20: upper + (upper - mid)}[want]
		if math.Abs(lo-edge) > 1e-6 {
			t.Fatalf("position %v at close %v, band %v", want, lo, edge)
		}
	}
	// A flat month line sits at the middle with no slope.
	flat := []Bar{}
	for i := 0; i < 21; i++ {
		flat = append(flat, testBar("2026-01-02", 50))
	}
	Technical(flat, DefaultDefinition())
	if flat[20].Values["boll_position"] != 0. || flat[20].Values["ma20_slope"] != 0. {
		t.Fatalf("flat %v %v", flat[20].Values["boll_position"], flat[20].Values["ma20_slope"])
	}
}
