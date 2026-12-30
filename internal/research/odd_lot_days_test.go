package research

import (
	"context"
	"math"
	"reflect"
	"testing"
	"time"
)

// oddLotRows are 160 trading days; day 100 has the exchange's row for a day of
// odd lots only, prices of 0 and a small volume, and day 101 follows it.
func oddLotRows() []map[string]any {
	rows := []map[string]any{}
	day, prev := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), 100.
	for i := 0; i < 160; i++ {
		c := 100 + 5*math.Sin(float64(i)/6)
		rows = append(rows, map[string]any{"date": day.AddDate(0, 0, i).Format("2006-01-02"), "open": prev, "high": math.Max(prev, c) + .5, "low": math.Min(prev, c) - .5, "close": c, "volume": 2e6 + float64(i)*1e4, "amount": c * 2e6, "change": c - prev, "market": "twse", "has_price": true, "confirmed_zero": false})
		prev = c
	}
	for k, v := range map[string]any{"open": 0., "high": 0., "low": 0., "close": 0., "volume": 450., "amount": 45000., "change": 0.} {
		rows[100][k] = v
	}
	return rows
}

func loadOddLots(t *testing.T, rows []map[string]any, screen bool, version string) []Bar {
	t.Helper()
	d := Definition{Type: "daily", Entry: Condition{Op: "gt", Left: Operand{Field: "ema", Period: 20}, Right: Operand{Value: 0.}}, HornLookback: 60}
	// Two days, so that every bar has every field: one alone works out of the
	// days before it only what its condition reads (wanted).
	start, end := text(rows[len(rows)-2]["date"]), text(rows[len(rows)-1]["date"])
	input, err := load(context.Background(), nil, rowSource{rows}, d, liveInstrument, start, end, screen, version)
	if err != nil {
		t.Fatal(err)
	}
	return input.Daily
}

// A screening passes over a day of odd lots only: every price indicator of the
// other days is that of the series without the day.
func TestScreeningPassesOverOddLotDays(t *testing.T) {
	rows := oddLotRows()
	got := loadOddLots(t, rows, true, EngineVersion)
	want := loadOddLots(t, append(append([]map[string]any{}, rows[:100]...), rows[101:]...), true, EngineVersion)
	if len(got) != 160 || len(want) != 159 {
		t.Fatal(len(got), len(want))
	}
	if odd := got[100]; odd.Gap || !odd.Untraded || odd.Values["close"] != nil || odd.Values["sma"] != nil {
		t.Fatalf("the odd-lot day %+v", odd)
	}
	price := []string{"close", "sma_5", "sma_20", "sma_60", "ema_20", "rsi", "atr", "boll_middle", "boll_upper", "boll_lower", "bandwidth", "bandwidth_lower", "ma20_slope", "squeeze", "k", "d", "rsv", "dif", "macd_signal", "osc", "boll_bull_horn", "boll_bear_horn"}
	for i, b := range want {
		at := i
		if i >= 100 {
			at++
		}
		for _, k := range price {
			if !reflect.DeepEqual(got[at].Values[k], b.Values[k]) {
				t.Fatalf("%s %s: %v, without the day %v", b.Date, k, got[at].Values[k], b.Values[k])
			}
		}
	}
	last := got[159].Values
	for _, k := range price {
		if last[k] == nil {
			t.Errorf("no %s on the last day", k)
		}
	}
}

// Runs of earlier versions, and backtests of any, start their indicators anew
// after the day; a day whose price is missing still does in a screening.
func TestOddLotDaysElsewhereAndRealGaps(t *testing.T) {
	restarts := func(name string, bars []Bar) {
		t.Helper()
		if !bars[100].Gap || bars[100].Untraded {
			t.Fatalf("%s: the day is no gap: %+v", name, bars[100])
		}
		if bars[119].Values["sma_20"] != nil || bars[120].Values["sma_20"] == nil {
			t.Fatalf("%s: the average does not start anew: %v %v", name, bars[119].Values["sma_20"], bars[120].Values["sma_20"])
		}
	}
	restarts("a screening of research-v21", loadOddLots(t, oddLotRows(), true, RecentBarsEngineVersion))
	restarts("a backtest", loadOddLots(t, oddLotRows(), false, EngineVersion))
	if !reflect.DeepEqual(loadOddLots(t, oddLotRows(), false, EngineVersion), loadOddLots(t, oddLotRows(), false, RecentBarsEngineVersion)) {
		t.Fatal("a backtest differs from research-v21")
	}
	missing := oddLotRows()
	missing[100]["close"] = nil
	restarts("a missing price", loadOddLots(t, missing, true, EngineVersion))
}

// On the day itself a condition on the price has no value, and a 盤中價
// screening takes the live price.
func TestOddLotDayItself(t *testing.T) {
	rows := oddLotRows()[:101]
	day := text(rows[100]["date"])
	d := liveDefinition(Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "sma", Period: 20}})
	input, err := load(context.Background(), nil, rowSource{rows}, d.Research(), liveInstrument, day, day, true, EngineVersion)
	if err != nil {
		t.Fatal(err)
	}
	if r := ScreenEvaluate(d, input, day); r["status"] != "unknown" || r["close"] != nil {
		t.Fatal(r["status"], r["close"])
	}
}
