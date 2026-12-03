package analysis

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"reflect"
	"testing"
)

func TestBrokerWholeLotsAggregationAndMissing(t *testing.T) {
	days := []ChipDay{}
	branches := map[string]BranchDay{}
	for i := 0; i < 20; i++ {
		date := fmt.Sprintf("2026-10-%02d", i+1)
		days = append(days, ChipDay{Date: date, HasPrice: true, Volume: Ptr(1000999), Issued: Ptr(2000123)})
		// A has two price rows. Flooring before combining them loses a whole lot.
		branches[date] = BranchDay{Complete: true, Branches: []BranchNet{{ID: "A", Buy: 600, Sell: 500}, {ID: "A", Buy: 899, Sell: 1}, {ID: "a", Buy: 500, Sell: 1200}}}
	}
	for _, n := range []int{1, 5, 10, 20} {
		raw := RankBrokerInterval(days, branches, "stock", "", 19, n)
		whole := RankBrokerIntervalRounded(days, branches, "stock", "", 19, n, true)
		if *raw.NetShares != float64(n)*298 || *whole.NetShares != 0 || *whole.Ratio != 0 || *whole.Volume != float64(n)*1000000 || whole.Buyers[0].Buy != float64(n)*1000 || whole.Sellers[0].ID != "a" {
			t.Fatal(n, raw, whole)
		}
		if *whole.Issued != 2000123 || whole.Algorithm != BrokerIntervalLotVersion || whole.Rounding != "daily_lots" || whole.VolumeBasis != "daily_whole_lots" || !reflect.DeepEqual(raw, RankBrokerInterval(days, branches, "stock", "", 19, n)) {
			t.Fatal("mutated source, wrong denominator or metadata", whole)
		}
	}
	if v := RankBrokerIntervalRounded(days, branches, "stock", "2026-10-19", 19, 5, true); v.Status != "new_listing" {
		t.Fatal(v)
	}
	if v := RankBrokerIntervalRounded(days, branches, "stock", "", 0, 5, true); v.Status != "insufficient_history" {
		t.Fatal(v)
	}
	if v := RankBrokerIntervalRounded(days, branches, "etf", "", 19, 5, true); v.NetShares == nil || v.Ratio != nil {
		t.Fatal(v)
	}
	days[19].Issued = nil
	if v := RankBrokerIntervalRounded(days, branches, "stock", "", 19, 5, true); v.NetShares == nil || v.Status != "missing_shares" {
		t.Fatal(v)
	}
	bad := branches[days[18].Date]
	bad.Branches[0].Buy = math.NaN()
	branches[days[18].Date] = bad
	if v := RankBrokerIntervalRounded(days, branches, "stock", "", 19, 5, true); v.NetShares != nil || len(v.MissingDates) != 1 {
		t.Fatal(v)
	}
	delete(branches, days[18].Date)
	if v := RankBrokerIntervalRounded(days, branches, "stock", "", 19, 5, true); v.NetShares != nil || len(v.MissingDates) != 1 {
		t.Fatal(v)
	}
}

func TestChipRounding3324ScreenshotAndInstitutionReconstruction(t *testing.T) {
	var fixture struct {
		Days     []ChipDay            `json:"days"`
		Branches map[string]BranchDay `json:"branches"`
	}
	b, err := os.ReadFile("../../testdata/chip-rounding-3324.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &fixture); err != nil {
		t.Fatal(err)
	}
	days := fixture.Days
	point := DeriveChipHistory(InstitutionDisplayDays(days, true, true), "stock", "2004-01-01")[len(days)-1]
	for j, n := range []int{1, 5, 10, 20} {
		v := RankBrokerIntervalRounded(days, fixture.Branches, "stock", "2004-01-01", len(days)-1, n, true)
		want := []float64{471, 201, -238, 217}[j] * 1000
		if v.NetShares == nil || *v.NetShares != want || *v.Ratio != want/93661403 || *v.Volume != []float64{4738, 24370, 52146, 84654}[j]*1000 {
			t.Fatal(n, v)
		}
		if j == 1 {
			buy, sell := 0.0, 0.0
			for _, b := range v.Buyers {
				buy += b.Net
			}
			for _, b := range v.Sellers {
				sell += b.Net
			}
			if buy != 1958000 || sell != -1757000 {
				t.Fatal("5-day top15 evidence", buy, sell)
			}
		}
		for k, w := range []ChipWindow{point.Foreign[j], point.Trust[j]} {
			expected := [][]float64{{293, 75, 198, 1132}, {0, 538, 1057, 1126}}[k][j] * 1000
			if w.NetShares == nil || *w.NetShares != expected || *w.Ratio != expected/93661403 {
				t.Fatal(k, n, w)
			}
		}
		exact := RankBrokerInterval(days, fixture.Branches, "stock", "2004-01-01", len(days)-1, n)
		if math.Abs(*exact.NetShares-[]float64{470547, 206127, -220898, 233419}[j]) > .001 {
			t.Fatal("exact changed", exact)
		}
	}
}
