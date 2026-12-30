package research

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"twstock/internal/analysis"
)

func TestWholeChipCatalogAndChartParity(t *testing.T) {
	var fixture struct {
		Days     []analysis.ChipDay            `json:"days"`
		Branches map[string]analysis.BranchDay `json:"branches"`
	}
	raw, err := os.ReadFile("../../testdata/chip-rounding-3324.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	inst := Instrument{Symbol: "3324", Kind: "stock", Listed: "2004-01-01"}
	bars := make([]Bar, len(fixture.Days))
	for i, d := range fixture.Days {
		bars[i] = Bar{Date: d.Date, Key: d.Date, Values: map[string]any{}, Volume: *d.Volume, Close: 100, High: 101, Low: 99}
	}
	applyChipFields(bars, fixture.Days, inst, nil)
	applyIntervalFields(bars, fixture.Days, fixture.Branches, inst)
	exact, _ := json.Marshal(bars)
	applyWholeInstitutionFields(bars, fixture.Days, inst)
	applyIntervalFieldsRounded(bars, fixture.Days, fixture.Branches, inst, true)
	count := 0
	last := len(bars) - 1
	for _, f := range Fields {
		c, ok := wholeChipFieldByID(f.ID)
		if !ok {
			continue
		}
		count++
		if !f.Implemented || f.Warmup != c.Period || f.StockOnly != c.Capital || f.Frequency != "daily" || f.Group != "籌碼整張累計" {
			t.Fatal(f)
		}
		if c.Period == 30 {
			if bars[last].Values[f.ID] != nil || bars[last].FieldInfo[f.ID].Status != "insufficient_history" {
				t.Fatal("20-session fixture cannot produce a 30-day value", f.ID)
			}
			continue
		}
		want := map[string]map[int]float64{"foreign": {1: 293, 5: 75, 10: 198, 20: 1132}, "trust": {1: 0, 5: 538, 10: 1057, 20: 1126}, "broker": {1: 471, 5: 201, 10: -238, 20: 217}}[c.Participant][c.Period]
		if c.Capital {
			want = want * 1000 / 93661403
			if f.DisplayUnit != "%" {
				t.Fatal(f)
			}
		} else if f.Unit != "張" {
			t.Fatal(f)
		}
		if bars[last].Values[f.ID] != want || bars[last].FieldInfo[f.ID].Rounding != "daily_lots" {
			t.Fatal(f.ID, want, bars[last].Values[f.ID], bars[last].FieldInfo[f.ID])
		}
		if c.Capital && (*bars[last].FieldInfo[f.ID].Issued != 93661403 || bars[last].FieldInfo[f.ID].SharesSource == nil) {
			t.Fatal("missing denominator evidence", f.ID)
		}
	}
	if count != 30 {
		t.Fatal(count)
	}
	d := DefaultDefinition()
	d.Entry = Condition{Op: "and", Children: []Condition{
		{Op: "gte", Left: Operand{Field: "foreign_whole_lots5"}, Right: Operand{Value: 75.}},
		{Op: "or", Children: []Condition{
			{Op: "gte", Left: Operand{Field: "trust_whole_capital10"}, Right: Operand{Value: .01}},
			{Op: "gte", Left: Operand{Field: "broker_interval_whole_capital20"}, Right: Operand{Value: .02}},
		}},
		{Op: "gte", Left: Operand{Field: "volume_sma5_pct"}, Right: Operand{Value: .97}},
	}}
	d.Exit = Condition{Op: "not", Children: []Condition{{Op: "gt", Left: Operand{Field: "broker_interval_whole_lots10"}, Right: Operand{Value: 0.}}}}
	d.Sort = Operand{Field: "broker_interval_whole_lots20", Lag: 2, Window: 3, Aggregate: "mean"}
	if err = d.Validate(); err != nil {
		t.Fatal(err)
	}
	Technical(bars, d)
	if e := Evaluate(d.Entry, bars, last); e.Result == nil || !*e.Result {
		t.Fatal(e)
	}
	if e := Evaluate(d.Exit, bars, last); e.Result == nil || !*e.Result {
		t.Fatal(e)
	}
	if len(ScreenDatasets(d)) != 0 || ScreenLookback(d) < 25 {
		t.Fatal("dependencies", ScreenDatasets(d), ScreenLookback(d))
	}
	// New fields must never rewrite exact values/evidence.
	var old []Bar
	json.Unmarshal(exact, &old)
	for i, b := range old {
		for id, v := range b.Values {
			if !reflect.DeepEqual(v, bars[i].Values[id]) {
				t.Fatal("exact changed", id)
			}
		}
	}
	// The v5 chart-volume engine remains supported and calculates identical values.
	for _, version := range []string{VolumeEngineVersion, EngineVersion} {
		var bs []Bar
		json.Unmarshal(exact, &bs)
		TechnicalVersion(bs, d, version)
		if bs[last].Values["volume_sma5_pct"] != bars[last].Values["volume_sma5_pct"] {
			t.Fatal("v5 changed")
		}
	}
}

func TestWholeChipMissingPreservesThreeStates(t *testing.T) {
	days := []analysis.ChipDay{}
	bars := []Bar{}
	for i := 0; i < 20; i++ {
		date := "2026-10-" + []string{"01", "02", "05", "06", "07", "08", "09", "12", "13", "14", "15", "16", "19", "20", "21", "22", "23", "26", "27", "28"}[i]
		days = append(days, analysis.ChipDay{Date: date, HasPrice: true, ForeignBuy: analysis.Ptr(1499), ForeignSell: analysis.Ptr(501), TrustBuy: analysis.Ptr(500), TrustSell: analysis.Ptr(1200), Issued: analysis.Ptr(1000123)})
		bars = append(bars, Bar{Date: date, Values: map[string]any{}})
	}
	days[19].Issued = nil
	applyWholeInstitutionFields(bars, days, Instrument{Kind: "stock"})
	if bars[19].Values["foreign_whole_lots20"] != 20. || bars[19].Values["foreign_whole_capital20"] != nil || bars[19].FieldInfo["foreign_whole_lots20"].Reason != "" {
		t.Fatal(bars[19])
	}
	days[18].TrustBuy = nil
	applyWholeInstitutionFields(bars, days, Instrument{Kind: "stock"})
	unknown := Condition{Op: "gt", Left: Operand{Field: "trust_whole_lots5"}, Right: Operand{Value: 0.}}
	yes := Condition{Op: "gt", Left: Operand{Field: "foreign_whole_lots20"}, Right: Operand{Value: 0.}}
	if e := Evaluate(Condition{Op: "not", Children: []Condition{unknown}}, bars, 19); e.Result != nil {
		t.Fatal(e)
	}
	if e := Evaluate(Condition{Op: "or", Children: []Condition{yes, unknown}}, bars, 19); e.Result == nil || !*e.Result || e.Children[1].Reason == "" {
		t.Fatal(e)
	}
	applyWholeInstitutionFields(bars, days, Instrument{Kind: "etf"})
	if bars[19].FieldInfo["foreign_whole_capital20"].Status != "not_applicable" || bars[19].Values["foreign_whole_lots20"] != 20. {
		t.Fatal(bars[19])
	}
	applyWholeInstitutionFields(bars, days, Instrument{Kind: "stock", Listed: days[18].Date})
	if bars[19].FieldInfo["foreign_whole_lots5"].Status != "new_listing" {
		t.Fatal(bars[19])
	}
}
