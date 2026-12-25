package httpapi

import (
	"math"
	"testing"
	"time"

	"twstock/internal/realtime"
)

func pineDividendPoint(t *testing.T, date string, gross float64) pineEventPoint {
	t.Helper()
	day, err := time.ParseInLocation(time.DateOnly, date, realtime.Taipei)
	if err != nil {
		t.Fatal(err)
	}
	return pineEventPoint{Time: day.Add(9 * time.Hour).UnixMilli(), Value: &gross}
}

// The values are the archived native series of
// testdata/pine-tv-taiwan-dividend-history-20261126-*.csv.gz and
// pine-tv-taiwan-corporate-calendar-20261124-v4-1M.csv.gz.
func TestPineNetDividendsRestateGrossForLaterShareActions(t *testing.T) {
	// The gross amounts carry the single-precision digits of the native series.
	etf := []pineEventPoint{
		pineDividendPoint(t, "2021-01-22", 3.04999995),
		pineDividendPoint(t, "2025-01-17", 2.70000005),
		pineDividendPoint(t, "2025-07-21", 0.360000014),
		pineDividendPoint(t, "2026-01-22", 1),
	}
	pineNetDividends(etf, map[string]float64{"2025-06-18": 4})
	for i, want := range []float64{0.7624999875, 0.6750000125, math.NaN(), math.NaN()} {
		got := etf[i].Value
		if math.IsNaN(want) {
			if got != nil {
				t.Errorf("0050 payout %d: got %v, want na", i, *got)
			}
		} else if got == nil || *got != want {
			t.Errorf("0050 payout %d: got %v, want %v", i, pineValueText(got), want)
		}
	}

	// TSMC's 0.5% stock dividends of 2007, 2008 and 2009, each on the payout's
	// own ex-date. Its 2006 net implies a 2.995% issue rather than the declared
	// 3%, so that year is left to the issuance records.
	stock := []pineEventPoint{
		pineDividendPoint(t, "2007-07-16", 2.99951),
		pineDividendPoint(t, "2009-07-06", 2.99989),
		pineDividendPoint(t, "2010-07-07", 2.99996),
	}
	pineNetDividends(stock, map[string]float64{"2007-07-16": 1.005, "2008-07-16": 1.005, "2009-07-06": 1.005})
	for i, want := range []float64{2.95496, 2.98497, math.NaN()} {
		got := stock[i].Value
		if math.IsNaN(want) {
			if got != nil {
				t.Errorf("2330 payout %d: got %v, want na", i, *got)
			}
		} else if got == nil || math.Abs(*got-want) > 5e-6 {
			t.Errorf("2330 payout %d: got %v, want %v", i, pineValueText(got), want)
		}
	}
}

func pineValueText(value *float64) any {
	if value == nil {
		return "na"
	}
	return *value
}

// The answer is the same to its last bit each time it is asked for
// (2026-12-25: 1240's differed, so did a sum over them in the two engines).
func TestPineNetDividendsAreTheSameEveryTime(t *testing.T) {
	factors := map[string]float64{"2019-08-06": 1.03, "2020-08-27": 1.03, "2021-08-31": 1.05, "2022-08-23": 1.05, "2023-08-30": 1.02, "2024-08-28": 1.05, "2025-08-28": 1.07, "2026-09-02": 1.05}
	first := uint64(0)
	for i := range 200 {
		items := []pineEventPoint{pineDividendPoint(t, "2019-08-06", 1.5)}
		pineNetDividends(items, factors)
		bits := math.Float64bits(*items[0].Value)
		if i == 0 {
			first = bits
		}
		if bits != first {
			t.Fatalf("answer %d: %x, the first %x", i, bits, first)
		}
	}
}
