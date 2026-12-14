package research

import (
	"math"
	"strings"
	"testing"
)

func TestMarketFields(t *testing.T) {
	for id, want := range map[string]struct {
		product string
		period  int
	}{"taiex_close": {"TAIEX", 0}, "taiex_sma60": {"TAIEX", 60}, "tpex_close": {"TPEX", 0}, "tpex_sma240": {"TPEX", 240}} {
		product, n, ok := marketField(id)
		if !ok || product != want.product || n != want.period {
			t.Fatal(id, product, n, ok)
		}
		f, ok := FieldByID(id)
		if !ok || f.Group != "大盤" || f.Unit != "點" || !f.Implemented || f.StockOnly || f.Warmup != 1 {
			t.Fatal(id, f)
		}
	}
	for _, id := range []string{"taiex_sma7", "close", "taiex", "sma"} {
		if _, _, ok := marketField(id); ok {
			t.Fatal(id)
		}
	}
}

// An average is of the index's own last n closes, the day's included; it has
// no value before n closes or over one that is not positive.
func TestMarketValues(t *testing.T) {
	closes := []indexClose{{"2026-01-05", 100}, {"2026-01-06", 102}, {"2026-01-07", 104}, {"2026-01-08", 0}, {"2026-01-09", 110}, {"2026-01-12", 112}, {"2026-01-13", 114}, {"2026-01-14", 116}}
	v := marketValues(closes, map[string]int{"taiex_close": 0, "taiex_sma3": 3})
	if _, ok := v["2026-01-06"]["taiex_sma3"]; ok {
		t.Fatal("two closes have no 3-day average", v["2026-01-06"])
	}
	if got := v["2026-01-07"]["taiex_sma3"]; got != 102 {
		t.Fatal(got)
	}
	for _, day := range []string{"2026-01-08", "2026-01-09", "2026-01-12"} {
		if _, ok := v[day]["taiex_sma3"]; ok {
			t.Fatal("an average over a zero close", day, v[day])
		}
	}
	if _, ok := v["2026-01-08"]["taiex_close"]; ok {
		t.Fatal("a zero close")
	}
	if got := v["2026-01-14"]["taiex_sma3"]; math.Abs(got-114) > 1e-9 || v["2026-01-14"]["taiex_close"] != 116 {
		t.Fatal(v["2026-01-14"])
	}
}

// Only the fields a definition names are read, by index.
func TestMarketNeeds(t *testing.T) {
	d := DefaultDefinition()
	d.Entry = Condition{Op: "and", Children: []Condition{
		{Op: "gt", Left: Operand{Field: "taiex_close"}, Right: Operand{Field: "taiex_sma60"}},
		{Op: "gt", Left: Operand{Field: "tpex_close"}, Right: Operand{Field: "tpex_sma20", Lag: 1}},
		{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "sma", Period: 20}},
	}}
	needs := marketNeeds(d)
	if len(needs) != 2 || needs["TAIEX"]["taiex_sma60"] != 60 || needs["TAIEX"]["taiex_close"] != 0 || needs["TPEX"]["tpex_sma20"] != 20 || len(needs["TPEX"]) != 2 {
		t.Fatal(needs)
	}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	d.Entry = Condition{Op: "gt", Left: Operand{Field: "taiex_close"}, Right: Operand{Field: "close"}}
	if err := d.Validate(); err == nil || !strings.Contains(err.Error(), "單位不同") {
		t.Fatal("an index's points against a price", err)
	}
}

func TestMarketIndexVersion(t *testing.T) {
	if !marketIndex(EngineVersion) || marketIndex(DelistingEngineVersion) || !delistingDays(DelistingEngineVersion) || !holdAndAdd(DelistingEngineVersion) || !screenedPool(DelistingEngineVersion) || !p2Horns(DelistingEngineVersion) || !supportedEngine(DelistingEngineVersion) || !supportedEngine(EngineVersion) {
		t.Fatal("v18 reads the market; v17 keeps its rules")
	}
}
