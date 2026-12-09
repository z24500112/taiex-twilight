package analysis

import (
	"fmt"
	"math"
	"testing"
)

func marginDays(highs []float64, margin float64) []MarginRatioDay {
	days := make([]MarginRatioDay, len(highs))
	for i, h := range highs {
		days[i] = MarginRatioDay{Date: fmt.Sprintf("d%03d", i), High: number(h), Margin: number(margin), Short: number(10), Issued: number(100_000_000)}
	}
	return days
}

// 3324 on 2026-09-24: its 1,750 high with 6,969 lots of margin and 205 of
// short against 93,076,837 issued shares.
func TestMarginRatio3324High(t *testing.T) {
	highs := []float64{1500, 1520, 1540, 1560, 1600, 1750, 1700, 1690, 1680, 1650, 1640, 1630}
	days := marginDays(highs, 7000)
	for i := range days {
		days[i].Issued = number(93076837)
	}
	days[5].Margin, days[5].Short = number(6969), number(205)
	points, found := DeriveMarginRatio(days, DefaultMarginLevels)
	if len(found) != 1 || found[0].Date != "d005" || found[0].Price != 1750 || found[0].ConfirmedOn != "d010" || !found[0].Counted {
		t.Fatalf("highs %+v", found)
	}
	if round2(*found[0].MarginRatio) != 7.49 || round2(*found[0].ShortRatio) != 0.22 {
		t.Fatalf("ratios %v %v", *found[0].MarginRatio, *found[0].ShortRatio)
	}
	// Known only once confirmed, five days later.
	if points[9].AverageHigh != nil || points[10].AverageCount != 1 || *points[10].AverageHigh != *found[0].MarginRatio || points[10].AverageFrom != "d005" {
		t.Fatalf("average %+v %+v", points[9], points[10])
	}
	if points[5].Level != "danger" || points[0].BaselineRatio != nil {
		t.Fatalf("level/baseline %+v", points[5])
	}
}

func TestMarginRatioSwingHighs(t *testing.T) {
	// A flat top counts once, on its first day; an equal high before the day
	// or a higher one after it is no swing high.
	highs := []float64{1, 2, 3, 4, 5, 9, 9, 8, 7, 6, 5, 4}
	if _, found := DeriveMarginRatio(marginDays(highs, 7000), DefaultMarginLevels); len(found) != 1 || found[0].Date != "d005" {
		t.Fatalf("flat top %+v", found)
	}
	highs = []float64{1, 2, 3, 4, 5, 9, 8, 7, 6, 10, 5, 4}
	if _, found := DeriveMarginRatio(marginDays(highs, 7000), DefaultMarginLevels); len(found) != 0 {
		t.Fatalf("higher after %+v", found)
	}
	days := marginDays([]float64{1, 2, 3, 4, 5, 9, 8, 7, 6, 5, 4}, 7000)
	days[7].High = nil
	if _, found := DeriveMarginRatio(days, DefaultMarginLevels); len(found) != 0 {
		t.Fatal("a missing high around the day confirmed a swing high")
	}
}

// The average takes the latest twelve highs at or above the floor.
func TestMarginRatioAverageHigh(t *testing.T) {
	highs := []float64{}
	margins := []float64{}
	// Fifteen swing highs, each a peak of a 6-day climb and 6-day fall; their
	// margin ratios are 5%, 6%, ..., 19% of 100,000 lots.
	for k := 0; k < 15; k++ {
		for j := 0; j < 12; j++ {
			v := float64(100 + j)
			if j > 6 {
				v = float64(100 + 12 - j)
			}
			highs = append(highs, v)
			margins = append(margins, 1000)
		}
		margins[len(margins)-6] = float64(5000 + 1000*k)
	}
	days := marginDays(highs, 0)
	for i := range days {
		days[i].Margin = number(margins[i])
	}
	points, found := DeriveMarginRatio(days, DefaultMarginLevels)
	if len(found) != 15 || found[0].Counted || !found[1].Counted {
		t.Fatalf("highs %d %+v", len(found), found[:2])
	}
	last := points[len(points)-1]
	// The 5% high is left out; of 6%..19%, the latest twelve are 8%..19%.
	if last.AverageCount != 12 || math.Abs(*last.AverageHigh-13.5) > 1e-9 || last.AverageFrom != found[3].Date {
		t.Fatalf("average %+v", last)
	}
	floor := DefaultMarginLevels
	floor.Floor = 0
	if p, _ := DeriveMarginRatio(days, floor); math.Abs(*p[len(p)-1].AverageHigh-13.5) > 1e-9 {
		t.Fatal("floor 0 changed the latest twelve")
	}
	floor.Floor = 18
	if p, _ := DeriveMarginRatio(days, floor); p[len(p)-1].AverageCount != 2 || *p[len(p)-1].AverageHigh != 18.5 {
		t.Fatal("fewer than twelve highs", p[len(p)-1])
	}
	if p := points[MarginBaselineDays]; p.BaselineDate != "d000" || *p.BaselineRatio != 1 {
		t.Fatalf("baseline %+v", p)
	}
}

func TestMarginLevels(t *testing.T) {
	l := DefaultMarginLevels
	for ratio, want := range map[float64]string{5.994: "normal", 5.996: "danger", 11.99: "danger", 12: "extreme"} {
		if got := l.Grade(&ratio); got != want {
			t.Errorf("%v: %s, want %s", ratio, got, want)
		}
	}
	if l.Grade(nil) != "" || !l.Valid() {
		t.Fatal("default levels")
	}
	for _, bad := range []MarginLevels{{Danger: 12, Extreme: 6, Floor: 6}, {Danger: 6, Extreme: 6, Floor: 6}, {Danger: 0, Extreme: 6}, {Danger: 6, Extreme: 101}, {Danger: 6.001, Extreme: 12}, {Danger: 6, Extreme: 12, Floor: -1}} {
		if bad.Valid() {
			t.Errorf("%+v accepted", bad)
		}
	}
	if !(MarginLevels{Danger: 4.5, Extreme: 9.25, Floor: 0}).Valid() {
		t.Error("two decimals refused")
	}
}
