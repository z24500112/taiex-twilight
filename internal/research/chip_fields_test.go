package research

import (
	"fmt"
	"strings"
	"testing"
	"twstock/internal/analysis"
)

func chipFixture() ([]Bar, []analysis.ChipDay) {
	bars, days := []Bar{}, []analysis.ChipDay{}
	for i := 1; i <= 25; i++ {
		date := fmt.Sprintf("2026-10-%02d", i)
		bars = append(bars, testBar(date, 100))
		issued := 1000000.
		if i == 25 {
			issued = 2000000
		}
		days = append(days, analysis.ChipDay{Date: date, HasPrice: true, Foreign: ptr(-1234.567), Trust: ptr(1000), Broker: ptr(0), Issued: &issued})
	}
	return bars, days
}

func TestChipFieldsUnitsAndPeriodParity(t *testing.T) {
	bars, days := chipFixture()
	applyChipFields(bars, days, Instrument{Kind: "stock", Listed: "2000-01-01"}, nil)
	seen := map[string]bool{}
	count := 0
	for _, f := range Fields {
		if seen[f.ID] {
			t.Fatal("duplicate field", f.ID)
		}
		seen[f.ID] = true
		chip, ok := chipFieldByID(f.ID)
		if !ok {
			continue
		}
		count++
		if f.Warmup != chip.Period || f.Frequency != "daily" || f.StockOnly != chip.Capital {
			t.Fatal(f)
		}
		if chip.Period == 30 {
			if bars[24].Values[f.ID] != nil || bars[24].FieldInfo[f.ID].Status != "insufficient_history" {
				t.Fatal("25 sessions cannot produce a 30-day value", f.ID)
			}
			continue
		}
		daily := map[string]float64{"foreign": -1234.567, "trust": 1000, "broker": 0}[chip.Participant]
		want := daily * float64(chip.Period) / 1000
		if chip.Capital {
			want = daily * float64(chip.Period) / 2000000
		}
		got, ok := num(bars[24].Values[f.ID])
		if !ok || abs(got-want) > 1e-10 {
			t.Fatal(f.ID, got, want)
		}
	}
	if count != 30 {
		t.Fatal(count)
	}
	f, _ := FieldByID("foreign_net")
	if f.Unit != "股" {
		t.Fatal("changed legacy shares")
	}
	if bars[24].Values["trust_capital5"] != .0025 {
		t.Fatal("used current/future or daily ratio average")
	}
}

func abs(v float64) float64 {
	if v < 0 {
		return -v
	}
	return v
}

func TestChipFieldsMissingAndThreeState(t *testing.T) {
	bars, days := chipFixture()
	days[21].Trust = nil
	days[24].Issued = nil
	applyChipFields(bars, days, Instrument{Kind: "stock", Listed: "2000-01-01"}, nil)
	if bars[24].Values["foreign_net_lots20"] == nil || bars[24].Values["foreign_capital20"] != nil {
		t.Fatal("shares dependency leaked into lots")
	}
	if bars[24].Values["trust_net_lots5"] != nil || bars[24].Values["trust_net_lots1"] != 1. {
		t.Fatal("skipped missing day")
	}
	unknown := Condition{Op: "gt", Left: Operand{Field: "trust_net_lots5"}, Right: Operand{Value: 0.}}
	yes := Condition{Op: "eq", Left: Operand{Field: "broker_net_lots20"}, Right: Operand{Value: 0.}}
	x := Evaluate(Condition{Op: "or", Children: []Condition{unknown, yes}}, bars, 24)
	if x.Result == nil || !*x.Result || !strings.Contains(x.Children[0].Reason, "2026-10-22") {
		t.Fatal(x)
	}
	if Evaluate(Condition{Op: "not", Children: []Condition{unknown}}, bars, 24).Result != nil {
		t.Fatal("NOT unknown")
	}
	days[21].Trust = ptr(1000)
	days[21].HasPrice = false
	applyChipFields(bars, days, Instrument{Kind: "stock"}, nil)
	if bars[24].Values["trust_net_lots5"] != nil {
		t.Fatal("accepted missing formal price")
	}
	days[21].HasPrice = true
	applyChipFields(bars, days, Instrument{Kind: "etf"}, nil)
	if bars[24].Values["trust_net_lots5"] != 5. || bars[24].Values["trust_capital5"] != nil || bars[24].FieldInfo["trust_capital5"].Status != "not_applicable" {
		t.Fatal("ETF")
	}
	applyChipFields(bars, days, Instrument{Kind: "stock", Listed: "2026-10-24"}, nil)
	if bars[24].FieldInfo["trust_net_lots5"].Status != "new_listing" {
		t.Fatal("listing")
	}
}

func TestChipFieldValidationAndNestedWarmup(t *testing.T) {
	d := DefaultScreen()
	d.Condition = Condition{Op: "and", Children: []Condition{{Op: "gte", Left: Operand{Field: "foreign_net_lots5"}, Right: Operand{Value: -10.}}, {Op: "or", Children: []Condition{{Op: "gte", Left: Operand{Field: "trust_capital10"}, Right: Operand{Value: .01}}, {Op: "gte", Left: Operand{Field: "broker_capital20"}, Right: Operand{Value: .02}}}}}}
	if e := d.Validate(); e != nil {
		t.Fatal(e)
	}
	d.Condition = Condition{Op: "gt", Left: Operand{Field: "foreign_net_lots5"}, Right: Operand{Field: "foreign_net"}}
	if e := d.Validate(); e == nil {
		t.Fatal("compared shares and lots")
	}
	d.Condition = Condition{Op: "count", Window: 10, Count: 3, Children: []Condition{{Op: "gt", Left: Operand{Field: "trust_net_lots30", Lag: 3, Aggregate: "mean", Window: 5}, Right: Operand{Value: 0.}}}}
	if n := ScreenLookback(d.Research()); n < 47 {
		t.Fatal("lost nested warmup", n)
	}
}
