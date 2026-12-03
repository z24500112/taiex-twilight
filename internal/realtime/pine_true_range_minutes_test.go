package realtime

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestPineTrueRangeMinuteInputs(t *testing.T) {
	read := func(name string, value any) {
		t.Helper()
		f, err := os.Open("../../testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		r, err := gzip.NewReader(f)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		if err := json.NewDecoder(r).Decode(value); err != nil {
			t.Fatal(err)
		}
	}
	var input struct{ Raw []Bar }
	var captured struct {
		Additional struct{ Raw []Bar }
		Market     string
		AsOf       time.Time
		Dates      []string
		Minutes    map[int][]Bar
	}
	read("pine-site-taiwan-timeframe-flags-20261126-recent.json.gz", &input)
	read("pine-site-taiwan-true-range-20261126-minutes.json.gz", &captured)
	rows := append(captured.Additional.Raw, input.Raw...)
	for _, interval := range []int{1, 5, 10, 15, 30, 60} {
		bars := AggregateContinuousMarket(rows, interval, captured.AsOf, func(string) string { return captured.Market }, captured.Dates)
		saved := captured.Minutes[interval]
		if len(bars) == 0 || len(bars) != len(saved) {
			t.Fatalf("%d minute bars: replayed %d, captured %d", interval, len(bars), len(saved))
		}
		for i, b := range bars {
			// The receipt preserves UTC offsets, while the aggregator uses a named time zone.
			want := saved[i]
			if !b.Start.Equal(want.Start) || !b.End.Equal(want.End) {
				t.Fatalf("%d minutes: session bounds changed at %v", interval, b.Start)
			}
			want.Start, want.End = b.Start, b.End
			if !reflect.DeepEqual(want, b) {
				t.Fatalf("%d minutes: input changed at %v", interval, b.Start)
			}
		}
	}
}
