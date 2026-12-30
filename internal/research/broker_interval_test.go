package research

import (
	"testing"
	"twstock/internal/analysis"
)

func TestIntervalFieldChartParityAndUnknown(t *testing.T) {
	bars, days := chipFixture()
	details := map[string]analysis.BranchDay{}
	for _, d := range days {
		details[d.Date] = analysis.BranchDay{Date: d.Date, Complete: true, Branches: []analysis.BranchNet{{ID: "x", Buy: 1234.567}, {ID: "y", Sell: 500}}}
	}
	inst := Instrument{Kind: "stock"}
	applyChipFields(bars, days, inst, nil)
	old := bars[24].Values["broker_capital5"]
	applyIntervalFields(bars, days, details, inst)
	count := 0
	for _, f := range Fields {
		n, capital, ok := intervalField(f.ID)
		if !ok {
			continue
		}
		count++
		w := analysis.RankBrokerInterval(days, details, "stock", "", 24, n)
		if n == 30 {
			if bars[24].Values[f.ID] != nil || w.Status != "insufficient_history" {
				t.Fatal("25 sessions cannot produce a 30-day ranking")
			}
			continue
		}
		want := *w.NetShares / 1000
		if capital {
			want = *w.Ratio
		}
		if bars[24].Values[f.ID] != want {
			t.Fatal(f, bars[24].Values[f.ID], want)
		}
	}
	if count != 10 || bars[24].Values["broker_capital5"] != old {
		t.Fatal("catalog or legacy changed")
	}
	delete(details, days[23].Date)
	applyIntervalFields(bars, days, details, inst)
	unknown := Condition{Op: "gt", Left: Operand{Field: "broker_interval_lots5"}, Right: Operand{Value: 0.}}
	yes := Condition{Op: "gt", Left: Operand{Field: "broker_interval_lots1"}, Right: Operand{Value: 0.}}
	if Evaluate(Condition{Op: "not", Children: []Condition{unknown}}, bars, 24).Result != nil {
		t.Fatal("NOT unknown")
	}
	out := Evaluate(Condition{Op: "or", Children: []Condition{unknown, yes}}, bars, 24)
	if out.Result == nil || !*out.Result || out.Children[0].Reason == "" {
		t.Fatal(out)
	}
}
