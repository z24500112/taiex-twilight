package research

import (
	"strings"
	"testing"
	"time"
	"twstock/internal/analysis"
)

func TestThirtyDayResearchFieldsAndMissing(t *testing.T) {
	bars, days := []Bar{}, []analysis.ChipDay{}
	branches := map[string]analysis.BranchDay{}
	date, _ := time.Parse("2006-01-02", "2026-09-01")
	for len(days) < 35 {
		if date.Weekday() != time.Saturday && date.Weekday() != time.Sunday {
			key := date.Format("2006-01-02")
			issued := 1000000.
			if len(days) == 34 {
				issued = 2000000
			}
			bars = append(bars, testBar(key, 100))
			days = append(days, analysis.ChipDay{Date: key, HasPrice: true, Volume: ptr(100000), Foreign: ptr(998), ForeignBuy: ptr(1499), ForeignSell: ptr(501), Trust: ptr(-700), TrustBuy: ptr(500), TrustSell: ptr(1200), Broker: ptr(1000), Issued: &issued})
			branches[key] = analysis.BranchDay{Date: key, Complete: true, Branches: []analysis.BranchNet{{ID: "A", Buy: 2000}, {ID: "B", Sell: 500}}}
		}
		date = date.AddDate(0, 0, 1)
	}
	apply := func(kind, listed string) {
		inst := Instrument{Kind: kind, Listed: listed}
		applyChipFields(bars, days, inst, nil)
		applyWholeInstitutionFields(bars, days, inst)
		applyIntervalFields(bars, days, branches, inst)
		applyIntervalFieldsRounded(bars, days, branches, inst, true)
	}
	apply("stock", "2000-01-01")
	wants := map[string]float64{
		"foreign_net_lots30": 29.94, "trust_net_lots30": -21, "broker_net_lots30": 30,
		"foreign_capital30": .01497, "trust_capital30": -.0105, "broker_capital30": .015,
		"broker_interval_lots30": 45, "broker_interval_capital30": .0225,
		"foreign_whole_lots30": 30, "trust_whole_lots30": -30, "broker_interval_whole_lots30": 60,
		"foreign_whole_capital30": .015, "trust_whole_capital30": -.015, "broker_interval_whole_capital30": .03,
	}
	for id, want := range wants {
		f, ok := FieldByID(id)
		if !ok || !f.Implemented || f.ScreenOnly || f.Warmup != 30 || f.StockOnly != strings.Contains(id, "capital") {
			t.Fatal("missing field metadata", id, f)
		}
		if bars[28].Values[id] != nil || bars[28].FieldInfo[id].Status != "insufficient_history" || bars[29].Values[id] == nil {
			t.Fatal("29/30-session boundary", id)
		}
		if bars[34].Values[id] != want || bars[34].FieldInfo[id].From != days[5].Date {
			t.Fatal("wrong 30-day value or period", id, bars[34].Values[id], want)
		}
		d := DefaultDefinition()
		d.Entry = Condition{Op: "eq", Left: Operand{Field: id}, Right: Operand{Value: want}}
		d.Exit, d.Sort = d.Entry, Operand{Field: id}
		if err := d.Validate(); err != nil {
			t.Fatal(id, err)
		}
		if n := ScreenLookback(d); n < 30 {
			t.Fatal("screening truncated warmup", id, n)
		}
		if e := Evaluate(d.Entry, bars, 34); e.Result == nil || !*e.Result {
			t.Fatal("condition differs from card", id, e)
		}
	}
	// A gap outside the 20-day window must still invalidate the 30-day fields.
	days[5].Trust, days[5].TrustBuy = nil, nil
	delete(branches, days[5].Date)
	apply("stock", "2000-01-01")
	for _, id := range []string{"trust_net_lots30", "trust_whole_lots30", "broker_interval_lots30", "broker_interval_whole_lots30"} {
		if bars[34].Values[id] != nil || bars[34].Values[strings.TrimSuffix(id, "30")+"20"] == nil || !strings.Contains(bars[34].FieldInfo[id].Reason, days[5].Date) {
			t.Fatal("gap handling", id)
		}
		if e := Evaluate(Condition{Op: "not", Children: []Condition{{Op: "gt", Left: Operand{Field: id}, Right: Operand{Value: 0.}}}}, bars, 34); e.Result != nil {
			t.Fatal("unknown converted to false", id, e)
		}
	}
	apply("etf", "2000-01-01")
	if bars[34].Values["foreign_net_lots30"] != 29.94 || bars[34].Values["foreign_capital30"] != nil || bars[34].FieldInfo["foreign_whole_capital30"].Status != "not_applicable" {
		t.Fatal("ETF applicability")
	}
	apply("stock", days[10].Date)
	if bars[34].FieldInfo["foreign_net_lots30"].Status != "new_listing" || bars[34].Values["foreign_net_lots30"] != nil {
		t.Fatal("new listing accepted incomplete window")
	}
}
