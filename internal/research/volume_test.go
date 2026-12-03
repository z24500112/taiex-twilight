package research

import (
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"
)

func TestResearchChartVolumeParity(t *testing.T) {
	data, err := os.ReadFile("../../testdata/research-volume-parity.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name string
		Rows []struct {
			Key, Session   string
			Volume         *float64
			Reset, Forming bool
		}
		Checks map[string]map[string]*float64
	}
	if err = json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			bars := []Bar{}
			for _, r := range c.Rows {
				b := Bar{Key: r.Key, Session: r.Session, VolumeGap: r.Reset, Forming: r.Forming, VolumeMissing: r.Volume == nil, Close: 10, High: 11, Low: 9}
				if r.Volume != nil {
					b.Volume = *r.Volume
					b.ConfirmedZero = *r.Volume == 0
				}
				bars = append(bars, b)
			}
			Technical(bars, DefaultDefinition())
			for _, b := range bars {
				for front, id := range map[string]string{"volumeMean": "volume_sma5_lots", "volumeMean20": "volume_sma20_lots", "volumeRatio": "volume_sma5_pct"} {
					want, check := c.Checks[b.Key][front]
					if !check {
						continue
					}
					actual, valid := num(b.Values[id])
					if want == nil || b.Forming {
						if valid {
							t.Fatalf("%s %s unexpected %v", b.Key, id, actual)
						}
						continue
					}
					scale := 1000.
					if front == "volumeRatio" {
						scale = 100
					}
					if !valid || math.Abs(actual-*want/scale) > 1e-9 {
						t.Fatalf("%s %s: %v want %v", b.Key, id, b.Values[id], *want/scale)
					}
					if b.FieldInfo[id].From == "" || b.FieldInfo[id].Algorithm != ChartVolumeAlgorithm {
						t.Fatal("missing calculation evidence", b.FieldInfo[id])
					}
				}
			}
		})
	}
}

func TestChartVolumeConditionsAndVersionIsolation(t *testing.T) {
	makeBars := func() []Bar {
		bars := []Bar{}
		for i := 0; i < 22; i++ {
			b := testBar(time.Date(2026, 9, 1+i, 0, 0, 0, 0, time.UTC).Format("2006-01-02"), 10)
			b.Volume = 1000
			if i == 21 {
				b.Volume = 5000
			}
			bars = append(bars, b)
		}
		return bars
	}
	d := DefaultDefinition()
	d.Entry = Condition{Op: "and", Children: []Condition{
		{Op: "gte", Left: Operand{Field: "volume_sma5_pct"}, Right: Operand{Value: 1.5}},
		{Op: "or", Children: []Condition{
			{Op: "gt", Left: Operand{Field: "volume_sma5_lots"}, Right: Operand{Field: "volume_sma20_lots"}},
			{Op: "gt", Left: Operand{Field: "trust_net_lots5"}, Right: Operand{Value: 1.}},
		}},
	}}
	d.Sort = Operand{Field: "volume_sma20_lots"}
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	bars := makeBars()
	Technical(bars, d)
	if x := Evaluate(d.Entry, bars, 21); x.Result == nil || !*x.Result {
		t.Fatal(x)
	}
	if v := Value(bars, 21, d.Sort); v != 1.2 {
		t.Fatal("sorting units", v)
	}
	if len(ScreenDatasets(d)) != 0 || ScreenLookback(d) < 20 {
		t.Fatal("wrong dependencies")
	}
	if x := Evaluate(Condition{Op: "not", Children: []Condition{d.Entry}}, bars, 2); x.Result != nil {
		t.Fatal("NOT must preserve unknown", x)
	}
	for _, version := range []string{LegacyEngineVersion, ChipEngineVersion, HolderEngineVersion, IntervalEngineVersion} {
		old := makeBars()
		TechnicalVersion(old, d, version)
		if !supportedEngine(version) || old[21].Values["volume_sma5_pct"] != nil || old[21].Values["volume_ratio"] != 5. || old[21].Values["volume_ratio_pct"] != 5. {
			t.Fatal("old engine changed", version, old[21].Values)
		}
	}
	if bars[21].Values["volume_ratio"] != 5. {
		t.Fatal("legacy ratio overwritten")
	}
	if validateOperand(Operand{Field: "volume_sma5_pct", Period: 20}) == nil {
		t.Fatal("silently accepted a different fixed period")
	}
	d.Entry = Condition{Op: "gt", Left: Operand{Field: "volume_sma5_lots"}, Right: Operand{Field: "close"}}
	if d.Validate() == nil {
		t.Fatal("compared lots to price")
	}
	// A documented suspension is absent from the chart, never manufactured as zero.
	bars = makeBars()
	bars[19].VolumeMissing = true
	bars[19].Values["suspended"] = true
	Technical(bars, d)
	if bars[19].Values["volume_sma5_lots"] != nil || bars[20].Values["volume_sma20_lots"] != 1. {
		t.Fatal("documented suspension reset chart history")
	}
	// Source revisions rebuild all inclusive windows, without stale values.
	bars[20].VolumeMissing = true
	Technical(bars, d)
	if bars[21].Values["volume_sma5_lots"] != nil {
		t.Fatal("stale revised result")
	}
}
