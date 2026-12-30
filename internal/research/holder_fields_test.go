package research

import (
	"encoding/json"
	"math"
	"testing"
)

func holderRecords(date string, large float64) []map[string]any {
	rows := []map[string]any{}
	for level, units := range map[string]float64{"400,001-600,000": 100, "600,001-800,000": 100, "800,001-1,000,000": 100, "more than 1,000,001": large, "total": 1000} {
		rows = append(rows, map[string]any{"dataset": "TaiwanStockHoldingSharesPer", "date": date, "revision": float64(3), "payload": map[string]any{"date": date, "HoldingSharesLevel": level, "unit": units, "people": 1}})
	}
	return rows
}
func TestWeeklyScreenFieldsDatesUnitsAndUnknown(t *testing.T) {
	rows := append(holderRecords("2026-10-30", 200), holderRecords("2026-11-06", 250)...)
	rows = append(rows, holderRecords("2026-11-13", 900)...)
	bars := []Bar{testBar("2026-11-02", 100), testBar("2026-11-09", 100), testBar("2026-11-10", 100), testBar("2026-12-01", 100)}
	applyHolderFields(bars, holderWeeksOf(rows))
	if bars[0].Values["large_holder"] != .5 || bars[0].Values["large_holder_change400"] != nil {
		t.Fatal("future week or missing baseline", bars[0])
	}
	for _, b := range bars[1:3] {
		if b.Values["large_holder"] != .55 || b.Values["large_holder1000"] != .25 || math.Abs(number(b.Values["large_holder_change400"])-5) > 1e-9 {
			t.Fatal("units", b)
		}
		info := b.FieldInfo["large_holder_change400"]
		if info.StatDate != "2026-11-06" || info.PreviousStatDate != "2026-10-30" || info.PublicationVerified == nil || *info.PublicationVerified {
			t.Fatal(info)
		}
	}
	if bars[3].Values["large_holder1000"] != nil || bars[3].FieldInfo["large_holder1000"].Status != "stale" {
		t.Fatal("stale week carried indefinitely")
	}
	c := Condition{Op: "or", Children: []Condition{{Op: "gte", Left: Operand{Field: "large_holder_change400"}, Right: Operand{Value: 0.}}, {Op: "gte", Left: Operand{Field: "large_holder"}, Right: Operand{Value: .4}}}}
	if r := Evaluate(c, bars, 0); r.Result == nil || !*r.Result || r.Children[0].Result != nil {
		t.Fatal("three-state OR", r)
	}
	not := Condition{Op: "not", Children: []Condition{c.Children[0]}}
	if Evaluate(not, bars, 0).Result != nil {
		t.Fatal("NOT promoted unknown")
	}
	d := DefaultDefinition()
	d.Entry = c
	if d.Validate() == nil {
		t.Fatal("unverified weekly release entered trading strategy")
	}
	s := DefaultScreen()
	s.Condition = c
	if e := s.Validate(); e != nil {
		t.Fatal(e)
	}
	if ds := ScreenDatasets(s.Research()); len(ds) != 1 || ds[0] != "TaiwanStockHoldingSharesPer" {
		t.Fatal(ds)
	}
}

// A range of days has the weeks worked out once, of every record it holds: a
// day reads of them what it would of its own records.
func TestWeeksOfHoldingsWorkedOutOnce(t *testing.T) {
	rows, dates := []map[string]any{}, []string{}
	for i, date := range []string{"2026-10-30", "2026-11-06", "2026-11-13", "2026-11-27"} {
		for _, row := range holderRecords(date, 200+float64(i)*37) {
			if i == 2 && row["payload"].(map[string]any)["HoldingSharesLevel"] == "total" {
				continue
			}
			rows, dates = append(rows, row), append(dates, date)
		}
	}
	c := &screenCache{symbol: "2330", end: "2026-12-31", names: []string{"TaiwanStockHoldingSharesPer"}, records: &cachedRows{dates: dates, rows: rows}}
	for _, end := range []string{"2026-12-01", "2026-10-29", "2026-11-05", "2026-11-06", "2026-11-13", "2026-11-28"} {
		held, err := c.datasetRecords(t.Context(), "2330", end, c.names)
		if err != nil {
			t.Fatal(err)
		}
		once, each := []Bar{testBar("2026-10-29", 100), testBar(end, 100)}, []Bar{testBar("2026-10-29", 100), testBar(end, 100)}
		applyHolderFields(once, c.holderWeeks(held))
		applyHolderFields(each, holderWeeksOf(held))
		a, _ := json.Marshal(once)
		b, _ := json.Marshal(each)
		if string(a) != string(b) {
			t.Fatal(end, string(a), string(b))
		}
	}
	if len(c.weeks) != 4 {
		t.Fatal("weeks", len(c.weeks))
	}
}
func TestVolumePercentMatchesRatioAndCustomPeriod(t *testing.T) {
	bars := []Bar{}
	for i := 0; i < 21; i++ {
		b := testBar("2026-11-10", 100)
		b.Volume = 100
		bars = append(bars, b)
	}
	bars[20].Volume = 150
	d := DefaultDefinition()
	d.Entry = Condition{Op: "gte", Left: Operand{Field: "volume_ratio_pct", Period: 5}, Right: Operand{Value: 1.5}}
	Technical(bars, d)
	if bars[20].Values["volume_ratio"] != 1.5 || bars[20].Values["volume_ratio_pct"] != 1.5 || Value(bars, 20, d.Entry.Left) != 1.5 || bars[19].Values["volume_ratio_pct"] != nil {
		t.Fatal("volume mean includes current bar or units differ")
	}
}
