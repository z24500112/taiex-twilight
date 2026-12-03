package research

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestLegacyBollingerHornScreenReplay(t *testing.T) {
	data, err := os.ReadFile("../../testdata/bollinger-horns.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name  string
		Steps []struct {
			Close                float64
			Count                int
			Reset, Skip, Forming bool
			Horn                 string
		}
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			var bars []Bar
			var expected []string
			for _, step := range tc.Steps {
				for range max(1, step.Count) {
					date := time.Date(2026, 1, 1+len(bars), 0, 0, 0, 0, time.UTC).Format("2006-01-02")
					bars = append(bars, Bar{Key: date, Date: date, Close: step.Close, High: step.Close, Low: step.Close,
						Gap: step.Reset, ConfirmedZero: step.Skip, Forming: step.Forming})
					expected = append(expected, step.Horn)
				}
			}
			d := DefaultScreen()
			in := Input{Daily: bars, Instrument: Instrument{Symbol: "2330", Kind: "stock", Market: "twse"}}
			TechnicalVersion(bars, d.Research(), LegacyHornEngineVersion)
			for direction, field := range map[string]string{"bull": "boll_bull_horn", "bear": "boll_bear_horn"} {
				d.Condition = Condition{Op: "eq", Shortcut: "boll_horn", Left: Operand{Field: field}, Right: Operand{Value: true}}
				if err := d.Validate(); err != nil {
					t.Fatal(err)
				}
				for i, bar := range bars {
					want := "unmatched"
					if expected[i] == "" {
						want = "unknown"
					} else if expected[i] == direction {
						want = "matched"
					}
					if got := ScreenEvaluate(d, in, bar.Date)["status"]; got != want {
						t.Fatalf("%s %s: got %v, want %s", bar.Date, field, got, want)
					}
				}
			}
			for i := range bars {
				bars[i].Values = nil
			}
			TechnicalVersion(bars, d.Research(), WholeChipEngineVersion)
			if !supportedEngine(WholeChipEngineVersion) || !usesWholeChips(WholeChipEngineVersion) {
				t.Fatal("v6 whole-lot chip jobs must remain replayable")
			}
			for _, b := range bars {
				if b.Values["boll_bull_horn"] != nil || b.Values["boll_bear_horn"] != nil {
					t.Fatal("v6 job exposed v7 fields")
				}
			}
		})
	}
}
