package analysis

import (
	"fmt"
	"math"
	"testing"
)

func TestOwnershipExactWindowAndMissing(t *testing.T) {
	days := []OwnershipDay{}
	for i := 0; i < 22; i++ {
		days = append(days, OwnershipDay{Date: fmt.Sprintf("2026-10-%02d", i+1), Foreign: number(float64(100 + i)), Margin: number(float64(50 + i)), Short: number(0), TrustNet: number(1.234), DealerNet: number(-2), Issued: number(1000000)})
	}
	p := DeriveOwnership(days, "stock")[20]
	if p.BaselineDate != days[0].Date || p.WindowFrom != days[1].Date || *p.Categories[0].Change != 20 || math.Abs(*p.Categories[3].Change-24.68) > 1e-10 {
		t.Fatalf("wrong window: %+v", p)
	}
	if p.Categories[3].Balance != nil || p.Categories[5].Ratio != nil {
		t.Fatal("invented holdings")
	}
	if *p.Categories[2].Change != 0 || *p.Categories[2].Ratio != 0 {
		t.Fatal("zero lost")
	}
	days[4].TrustNet = nil
	days[20].Issued = nil
	p = DeriveOwnership(days, "stock")[20]
	if p.Categories[3].Change != nil || p.Categories[0].Change == nil || p.Categories[0].Ratio != nil {
		t.Fatal("missing data replaced")
	}
	p = DeriveOwnership(days, "etf")[19]
	if p.Categories[0].RatioReason != "不適用" || p.Categories[0].Change != nil {
		t.Fatal("ETF/baseline")
	}
}
func TestHolderRawThresholdsAndMissing(t *testing.T) {
	levels := []string{"400,001-600,000", "600,001-800,000", "800,001-1,000,000", "more than 1,000,001", "total", "差異數調整（說明4）", "200,001-400,000"}
	units := []float64{4149035, 5919536, 7013144, 36625554, 93735132, 999, 6465582}
	rows := []HolderRow{}
	for i, l := range levels {
		rows = append(rows, HolderRow{Date: "2026-11-06", Level: l, Units: number(units[i]), People: number(1)})
	}
	w := DeriveHolders(rows)[0]
	if math.Abs(*w.Ratio400-(4149035+5919536+7013144+36625554)/93735132.0) > 1e-12 || *w.People400 != 4 || *w.People1000 != 1 {
		t.Fatalf("threshold/denominator: %+v", w)
	}
	if *w.Ratio1000 != 36625554/93735132.0 {
		t.Fatal("rounded percent used")
	}
	rows[0].Units = nil
	w = DeriveHolders(rows)[0]
	if w.Ratio400 != nil || w.Ratio1000 == nil || len(w.Missing) == 0 {
		t.Fatal("missing threshold")
	}
	rows[4].Units = nil
	w = DeriveHolders(rows)[0]
	if w.Ratio1000 != nil {
		t.Fatal("missing total")
	}
}
func TestAurasObservedPrecision(t *testing.T) {
	for _, c := range []struct {
		hold, flow, trust, issued float64
		rounded                   float64
	}{{38060917, 36170, 50365, 93661403, 38061}, {37934762, -168155, 397000, 93661403, 37935}} {
		d := OwnershipDay{Date: "2026-11-10", Foreign: number(c.hold / 1000), ForeignNet: number(c.flow / 1000), TrustNet: number(c.trust / 1000), Issued: number(c.issued)}
		p := DeriveOwnership([]OwnershipDay{d}, "stock")[0]
		if math.Round(*p.Categories[0].Balance) != c.rounded || *p.Categories[0].Ratio != c.hold/c.issued || *p.ForeignNet != c.flow/1000 {
			t.Fatal("holdings and flow confused")
		}
	}
}
