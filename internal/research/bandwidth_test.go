package research

import (
	"math"
	"testing"
)

// 布林帶寬 comes in two forms (2026-12-18): the international one, the
// band's width over the middle band, and 布林帶寬（下軌）, the width over the
// lower band. Both need 20 bars; a lower band at or below zero leaves the
// second unknown.
func TestBollingerBandwidthOverMiddleAndLowerBand(t *testing.T) {
	bars := []Bar{}
	for i := 0; i < 20; i++ {
		bars = append(bars, testBar("2026-01-02", float64(i+11)))
	}
	Technical(bars, DefaultDefinition())
	if bars[18].Values["bandwidth_lower"] != nil || bars[19].Values["bandwidth_lower"] == nil {
		t.Fatal("warm-up")
	}
	// Closes 11..30: middle 20.5, standard deviation sqrt(33.25).
	dev := math.Sqrt(33.25)
	upper, lower := 20.5+2*dev, 20.5-2*dev
	if got := number(bars[19].Values["bandwidth"]); math.Abs(got-(upper-lower)/20.5) > 1e-12 {
		t.Fatalf("international %v", got)
	}
	if got := number(bars[19].Values["bandwidth_lower"]); math.Abs(got-(upper-lower)/lower) > 1e-12 {
		t.Fatalf("over the lower band %v, want %v", got, (upper-lower)/lower)
	}
	// Closes 1..20 put the lower band below zero (10.5 − 2·5.77).
	low := []Bar{}
	for i := 0; i < 20; i++ {
		low = append(low, testBar("2026-01-02", float64(i+1)))
	}
	Technical(low, DefaultDefinition())
	if number(low[19].Values["boll_lower"]) >= 0 || low[19].Values["bandwidth"] == nil {
		t.Fatalf("lower band %v", low[19].Values["boll_lower"])
	}
	if v, ok := low[19].Values["bandwidth_lower"]; ok {
		t.Fatalf("bandwidth over a negative lower band %v", v)
	}
	// A flat month: no width.
	flat := []Bar{}
	for i := 0; i < 20; i++ {
		flat = append(flat, testBar("2026-01-02", 50))
	}
	Technical(flat, DefaultDefinition())
	if flat[19].Values["bandwidth_lower"] != 0. {
		t.Fatalf("flat %v", flat[19].Values["bandwidth_lower"])
	}
}

// The field list names both and keeps the international one's id.
func TestBandwidthFields(t *testing.T) {
	names := map[string]string{}
	for _, f := range Fields {
		names[f.ID] = f.Name
	}
	if names["bandwidth"] != "布林帶寬（國際）" || names["bandwidth_lower"] != "布林帶寬（下軌）" {
		t.Fatalf("%q %q", names["bandwidth"], names["bandwidth_lower"])
	}
}
