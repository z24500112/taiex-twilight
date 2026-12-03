package analysis

import (
	"reflect"
	"testing"
	"time"
)

func chipFixture() []ChipDay {
	return chipFixtureSize(25)
}

func chipFixtureSize(count int) []ChipDay {
	var days []ChipDay
	date, _ := time.Parse("2006-01-02", "2026-01-01")
	for len(days) < count {
		if date.Weekday() != time.Saturday && date.Weekday() != time.Sunday {
			n := float64(len(days) + 1)
			days = append(days, ChipDay{Date: date.Format("2006-01-02"), HasPrice: true, Foreign: Ptr(-n * 1000), Trust: Ptr(n * 1000), Broker: Ptr(0), Issued: Ptr(1000000), Revision: 1})
		}
		date = date.AddDate(0, 0, 1)
	}
	return days
}

func TestThirtyDayChipWindows(t *testing.T) {
	days := chipFixtureSize(35)
	periods := []int{1, 5, 10, 20, 30}
	points := DeriveChipHistoryPeriods(days, "stock", "", periods)
	if points[28].Trust[4].Status != "insufficient_history" || points[28].Trust[4].NetShares != nil {
		t.Fatal("29 sessions must not produce a 30-day total")
	}
	first, last := points[29], points[34]
	if *first.Trust[4].NetShares != 465000 || first.Trust[4].From != days[0].Date || *last.Trust[4].NetShares != 615000 || last.Trust[4].From != days[5].Date || *last.Foreign[4].NetShares != -615000 || *last.Broker[4].NetShares != 0 {
		t.Fatal("wrong rolling trading-day window", first, last)
	}
	legacy := DeriveChipHistory(days, "stock", "")
	for i, p := range legacy {
		if len(p.Foreign) != 4 || !reflect.DeepEqual(p.Foreign, points[i].Foreign[:4]) || !reflect.DeepEqual(p.Trust, points[i].Trust[:4]) || !reflect.DeepEqual(p.Broker, points[i].Broker[:4]) {
			t.Fatal("legacy research periods or values changed")
		}
	}
	days[34].Issued = Ptr(2000000)
	changed := DeriveChipHistoryPeriods(days, "stock", "", periods)
	if *changed[34].Trust[4].Ratio != .3075 || !reflect.DeepEqual(changed[33], points[33]) {
		t.Fatal("30-day ratio did not use cutoff shares")
	}
	days[5].Trust = nil // Inside 30 days, outside 20 days at the final date.
	last = DeriveChipHistoryPeriods(days, "stock", "", periods)[34]
	if last.Trust[4].Status != "missing_data" || last.Trust[4].NetShares != nil || !reflect.DeepEqual(last.Trust[4].MissingDates, []string{days[5].Date}) || last.Trust[3].NetShares == nil || last.Foreign[4].NetShares == nil {
		t.Fatal("missing day skipped or affected other windows", last)
	}
	newListing := DeriveChipHistoryPeriods(days[:29], "stock", days[0].Date, periods)[28]
	if newListing.Foreign[4].Status != "new_listing" {
		t.Fatal("new listing should explain insufficient sessions")
	}
	etf := DeriveChipHistoryPeriods(days, "etf", "", periods)[34].Foreign[4]
	if etf.Status != "not_applicable" || etf.NetShares == nil || etf.Ratio != nil {
		t.Fatal("ETF must retain net volume without capital ratio")
	}
	days[34].Issued = nil
	missingShares := DeriveChipHistoryPeriods(days, "stock", "", periods)[34].Foreign[4]
	if missingShares.Status != "missing_shares" || missingShares.NetShares == nil || missingShares.Ratio != nil {
		t.Fatal("missing shares hid the valid 30-day net")
	}
}
func TestChipHistoryWindowsAndSOPParity(t *testing.T) {
	days := chipFixture()
	points := DeriveChipHistory(days, "stock", "")
	last := points[24]
	for i, n := range []int{1, 5, 10, 20} {
		want := float64(n*(51-n)/2) * 1000
		if *last.Trust[i].NetShares != want || *last.Foreign[i].NetShares != -want || *last.Trust[i].Ratio != want/1000000 || *last.Broker[i].NetShares != 0 || *last.Broker[i].Ratio != 0 {
			t.Fatalf("period %d: %+v", n, last)
		}
	}
	var sop []Day
	for _, d := range days {
		sop = append(sop, Day{Date: d.Date, Volume: Ptr(100000), TrustNet: d.Trust, BrokerNet: d.Broker, Shares: d.Issued})
	}
	derived := Derive(sop)
	for i := 4; i < len(days); i++ {
		if *derived[i].Metrics.E != *points[i].Trust[1].Ratio {
			t.Fatal("five-day trust differs from E")
		}
	}
	// The cutoff's historical denominator is used, never the latest denominator.
	days[24].Issued = Ptr(2000000)
	next := DeriveChipHistory(days, "stock", "")
	if *next[23].Trust[1].Ratio != *points[23].Trust[1].Ratio || *next[24].Trust[1].Ratio != *points[24].Trust[1].Ratio/2 {
		t.Fatal("wrong historical denominator")
	}
}
func TestChipHistoryMissingIndependentParticipantsAndKinds(t *testing.T) {
	days := chipFixture()
	days[20].Trust = nil
	days[21].Broker = nil             // no evidence: cannot infer a zero
	days[22].ConfirmedNoTrades = true // observed zero retained in the broker input
	point := DeriveChipHistory(days, "stock", "")[24]
	if point.Trust[1].NetShares != nil || len(point.Trust[1].MissingDates) != 1 || point.Foreign[1].NetShares == nil || point.Broker[1].NetShares != nil || point.Trust[0].NetShares == nil {
		t.Fatal("gaps were skipped or spread to unrelated participants")
	}
	days[24].Issued = nil
	point = DeriveChipHistory(days, "stock", "")[24]
	if point.Foreign[3].NetShares == nil || point.Foreign[3].Ratio != nil || point.Foreign[3].Status != "missing_shares" {
		t.Fatal("shares gap hid valid numerator")
	}
	point = DeriveChipHistory(days, "etf", "")[24]
	if point.Foreign[3].NetShares == nil || point.Foreign[3].Ratio != nil || point.Foreign[3].Status != "not_applicable" {
		t.Fatal("ETF capital ratio")
	}
	days[24].HasPrice = false
	if DeriveChipHistory(days, "stock", "")[24].Foreign[0].NetShares != nil {
		t.Fatal("unpublished price day accepted")
	}
	if DeriveChipHistory(days, "stock", days[0].Date)[1].Foreign[1].Status != "new_listing" || DeriveChipHistory(days, "stock", "")[1].Foreign[1].Status != "insufficient_history" {
		t.Fatal("warmup reason")
	}
	if len(DeriveChipHistory(nil, "stock", "")) != 0 {
		t.Fatal("empty")
	}
}
