package analysis

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// seriesFixture is a stock's sessions with branch reports: some days
// missing, one with a bad row, branches coming and going and renamed, and
// whole-share counts that are not whole lots.
func seriesFixture(r *rand.Rand, n int, odd bool) ([]ChipDay, map[string]BranchDay) {
	days := []ChipDay{}
	detail := map[string]BranchDay{}
	date := time.Date(2025, 1, 2, 0, 0, 0, 0, time.UTC)
	issued := 25_000_000_000.0
	for i := 0; i < n; i++ {
		d := date.AddDate(0, 0, i).Format("2006-01-02")
		volume := float64(r.Intn(50_000_000) + 1)
		day := ChipDay{Date: d, HasPrice: r.Intn(40) != 0, Volume: &volume, Revision: int64(r.Intn(5)), Issued: &issued}
		if r.Intn(60) == 0 {
			day.Volume = nil
		}
		days = append(days, day)
		if r.Intn(25) == 0 {
			continue // no report that day
		}
		b := BranchDay{Date: d, Complete: true, Revision: int64(r.Intn(7)), Source: []string{"FinMind", "", "TWSE"}[r.Intn(3)]}
		for k := 0; k < 60; k++ {
			if r.Intn(3) == 0 {
				continue
			}
			id := fmt.Sprintf("%04d", k)
			buy, sell := float64(r.Intn(400_000)), float64(r.Intn(400_000))
			if odd && r.Intn(50) == 0 {
				buy += .5
			}
			b.Branches = append(b.Branches, BranchNet{ID: id, Name: fmt.Sprintf("分點%d-%d", k, r.Intn(2)), Buy: buy, Sell: sell})
			if r.Intn(10) == 0 { // a second row of the same branch that day
				b.Branches = append(b.Branches, BranchNet{ID: id, Name: fmt.Sprintf("分點%d-x", k), Buy: float64(r.Intn(1000)), Sell: 0})
			}
		}
		if r.Intn(80) == 0 {
			b.Branches = append(b.Branches, BranchNet{ID: "9999", Name: "壞", Buy: -1, Sell: 0})
		}
		if r.Intn(70) == 0 {
			b.Complete = false
		}
		detail[d] = b
	}
	return days, detail
}

func TestRankBrokerIntervalSeriesEqualsEachWindow(t *testing.T) {
	periods := []int{1, 5, 10, 20, 30}
	for seed := int64(1); seed <= 6; seed++ {
		r := rand.New(rand.NewSource(seed))
		days, detail := seriesFixture(r, 160, seed == 6)
		for _, listed := range []string{"", days[0].Date, days[40].Date} {
			for _, kind := range []string{"stock", "etf"} {
				for _, lots := range []bool{false, true} {
					got := RankBrokerIntervalSeries(days, detail, kind, listed, periods, lots)
					for i := range days {
						for k, n := range periods {
							want := RankBrokerIntervalRounded(days, detail, kind, listed, i, n, lots)
							if !reflect.DeepEqual(got[i][k], want) {
								t.Fatalf("seed %d listed %q %s lots %v day %d period %d:\n got %+v\nwant %+v", seed, listed, kind, lots, i, n, got[i][k], want)
							}
						}
					}
				}
			}
		}
	}
}

func TestRankBrokerIntervalSeriesIsFaster(t *testing.T) {
	r := rand.New(rand.NewSource(9))
	days, detail := seriesFixture(r, 700, false)
	for date, b := range detail {
		for k := 60; k < 700; k++ { // a big stock's many branches
			b.Branches = append(b.Branches, BranchNet{ID: fmt.Sprintf("%04d", k), Name: "分點", Buy: float64(r.Intn(5000)), Sell: float64(r.Intn(5000))})
		}
		detail[date] = b
	}
	periods := []int{1, 5, 10, 20, 30}
	started := time.Now()
	series := RankBrokerIntervalSeries(days, detail, "stock", "", periods, true)
	fast := time.Since(started)
	started = time.Now()
	for i := range days {
		for k, n := range periods {
			if w := RankBrokerIntervalRounded(days, detail, "stock", "", i, n, true); !reflect.DeepEqual(series[i][k].ChipWindow, w.ChipWindow) {
				t.Fatalf("day %d period %d differs", i, n)
			}
		}
	}
	slow := time.Since(started)
	t.Logf("series %v, each window %v", fast, slow)
	if fast*3 > slow {
		t.Fatalf("the series took %v against %v", fast, slow)
	}
	if math.IsNaN(float64(fast)) {
		t.Fatal()
	}
}

// A stock's real days and branch reports, exported as JSON lines
// (CHIP_REAL_DIR: days.jsonl as the chip history reads them, branches.jsonl
// one branch row each): the series equals each window, and how fast.
func TestRankBrokerIntervalSeriesRealData(t *testing.T) {
	dir := os.Getenv("CHIP_REAL_DIR")
	if dir == "" {
		t.Skip("set CHIP_REAL_DIR")
	}
	read := func(name string, each func([]byte)) {
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		s := bufio.NewScanner(f)
		s.Buffer(make([]byte, 1<<20), 1<<20)
		for s.Scan() {
			each(s.Bytes())
		}
	}
	days := []ChipDay{}
	read("days.jsonl", func(b []byte) {
		var d ChipDay
		if err := json.Unmarshal(b, &d); err != nil {
			t.Fatal(err)
		}
		days = append(days, d)
	})
	detail := map[string]BranchDay{}
	read("branches.jsonl", func(b []byte) {
		var r struct {
			Date, Source string
			Revision     int64
			ID, Name     *string
			Buy, Sell    *float64
		}
		if err := json.Unmarshal(b, &r); err != nil {
			t.Fatal(err)
		}
		day := detail[r.Date]
		day.Date, day.Complete, day.Revision, day.Source = r.Date, true, r.Revision, r.Source
		if r.ID != nil {
			day.Branches = append(day.Branches, BranchNet{ID: *r.ID, Name: *r.Name, Buy: *r.Buy, Sell: *r.Sell, Net: *r.Buy - *r.Sell})
		}
		detail[r.Date] = day
	})
	periods := []int{1, 5, 10, 20, 30}
	for _, lots := range []bool{false, true} {
		started := time.Now()
		series := RankBrokerIntervalSeries(days, detail, "stock", "", periods, lots)
		fast := time.Since(started)
		started = time.Now()
		complete := 0
		for i := range days {
			for k, n := range periods {
				want := RankBrokerIntervalRounded(days, detail, "stock", "", i, n, lots)
				if !reflect.DeepEqual(series[i][k], want) {
					t.Fatalf("lots %v day %s period %d:\n got %+v\nwant %+v", lots, days[i].Date, n, series[i][k], want)
				}
				if want.Status == "complete" {
					complete++
				}
			}
		}
		t.Logf("whole lots %v: %d days, %d complete windows, series %v, each window %v", lots, len(days), complete, fast, time.Since(started))
	}
}
