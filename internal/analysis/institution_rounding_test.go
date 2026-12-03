package analysis

import (
	"fmt"
	"math"
	"testing"
)

func TestInstitutionDailyBuySellFloorDisplay(t *testing.T) {
	days := make([]ChipDay, 20)
	for i := range days {
		days[i] = ChipDay{Date: fmt.Sprintf("2026-11-%02d", i+1), HasPrice: true, ForeignBuy: Ptr(1499), ForeignSell: Ptr(501), Foreign: Ptr(998), TrustBuy: Ptr(500), TrustSell: Ptr(1200), Trust: Ptr(-700), Issued: Ptr(2000000)}
	}
	exact := DeriveChipHistory(days, "stock", "2000-01-01")[19]
	roundedDays := InstitutionDisplayDays(days, true, true)
	rounded := DeriveChipHistory(roundedDays, "stock", "2000-01-01")[19]
	for j, n := range []int{1, 5, 10, 20} {
		if *rounded.Foreign[j].NetShares != float64(n)*1000 || *rounded.Trust[j].NetShares != float64(n)*-1000 || *exact.Foreign[j].NetShares != float64(n)*998 || *exact.Trust[j].NetShares != float64(n)*-700 {
			t.Fatal(n, rounded, exact)
		}
		if math.Abs(*rounded.Foreign[j].Ratio-float64(n)*1000/2000000) > 1e-12 {
			t.Fatal("historical denominator", rounded)
		}
	}
	if *days[0].Foreign != 998 || *days[0].Trust != -700 {
		t.Fatal("mutated source")
	}
	independent := InstitutionDisplayDays(days, true, false)
	if *independent[0].Foreign != 1000 || *independent[0].Trust != -700 {
		t.Fatal("other participant changed")
	}
	days[19].ForeignBuy, days[19].ForeignSell = Ptr(0), Ptr(0)
	days[18].ForeignBuy = nil
	x := DeriveChipHistory(InstitutionDisplayDays(days, true, false), "stock", "2000-01-01")[19]
	if x.Foreign[0].NetShares == nil || *x.Foreign[0].NetShares != 0 || x.Foreign[1].Status != "missing_data" || len(x.Foreign[1].MissingDates) != 1 {
		t.Fatal("zero versus missing", x)
	}
	days[18].ForeignBuy = Ptr(1499)
	x = DeriveChipHistory(InstitutionDisplayDays(days, true, true), "etf", "")[19]
	if x.Trust[3].NetShares == nil || x.Trust[3].Ratio != nil || x.Trust[3].Status != "not_applicable" {
		t.Fatal("ETF", x)
	}
}
