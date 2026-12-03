package research

import (
	"encoding/json"
	"math"
	"os"
	"testing"
)

func TestChartIndicatorParity(t *testing.T) {
	b, e := os.ReadFile("../../testdata/research-technical-parity.json")
	if e != nil {
		t.Fatal(e)
	}
	var fixture []struct {
		Key              string
		Close, High, Low float64
		Reset            bool
		Expected         map[string]any
	}
	if e = json.Unmarshal(b, &fixture); e != nil {
		t.Fatal(e)
	}
	bars := []Bar{}
	for _, r := range fixture {
		bars = append(bars, Bar{Key: r.Key, Close: r.Close, High: r.High, Low: r.Low, Gap: r.Reset, Values: map[string]any{}})
	}
	Technical(bars, DefaultDefinition())
	for i, r := range fixture {
		for front, back := range map[string]string{"middle": "boll_middle", "upper": "boll_upper", "lower": "boll_lower", "bandwidth": "bandwidth", "k": "k", "d": "d", "dif": "dif", "signal": "macd_signal", "osc": "osc", "squeeze": "squeeze"} {
			expected, actual := r.Expected[front], bars[i].Values[back]
			if expected == nil {
				if actual != nil {
					t.Fatalf("%d %s premature warmup", i, back)
				}
				continue
			}
			if n, ok := num(expected); ok {
				if front == "bandwidth" {
					n /= 100
				}
				v, valid := num(actual)
				if !valid || math.Abs(v-n) > 1e-8 {
					t.Fatalf("%d %s: %v != %v", i, back, actual, n)
				}
			} else if expected != actual {
				t.Fatalf("%d %s: %v != %v", i, back, actual, expected)
			}
		}
	}
}
