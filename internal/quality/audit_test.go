package quality

import (
	"encoding/json"
	"testing"
)

func TestSeedAuditCounts(t *testing.T) {
	b, e := seedFS.ReadFile("seeds/main-gap-resolution-20261104.json")
	if e != nil {
		t.Fatal(e)
	}
	var report struct {
		Items []struct{ Symbol, Category string }
	}
	if e = json.Unmarshal(b, &report); e != nil {
		t.Fatal(e)
	}
	counts := map[string]int{}
	seen := map[string]bool{}
	for _, v := range report.Items {
		if seen[v.Symbol] {
			t.Fatal("duplicate seed", v.Symbol)
		}
		seen[v.Symbol] = true
		counts[v.Category]++
	}
	if len(seen) != 325 || counts["recalculated"] != 156 || counts["terminated"] != 135 || counts["new_listing"] != 16 || counts["suspended"] != 18 {
		t.Fatal(counts)
	}
}

func TestReasonRequiresEvidenceAndFreshComputation(t *testing.T) {
	s := Snapshot{Date: "2026-11-04", Days: 20, PriceDays: 19, BrokerDays: 19, Gaps: []Gap{{Date: "2026-10-12", Price: true, Broker: true}}}
	Classify(&s)
	if s.Category != "unresolved" {
		t.Fatal(s)
	}
	start, resume := "2026-10-12", "2026-10-13"
	s.Events = []Event{{Kind: "suspension", Start: &start, Resume: &resume}}
	Classify(&s)
	if s.Category != "suspended" || !s.Resumed {
		t.Fatal(s)
	}
	s.Events = nil
	s.Listed = &resume
	Classify(&s)
	if s.Category != "new_listing" {
		t.Fatal(s)
	}
	s.Gaps = append(s.Gaps, Gap{Date: "2026-10-20", Broker: true})
	Classify(&s)
	if s.Category != "unresolved" {
		t.Fatal("post-listing hole must remain unknown", s)
	}
	s.Gaps = nil
	s.PriceDays = 20
	s.BrokerDays = 20
	n := .1
	s.Expected10 = &n
	s.Expected20 = &n
	Classify(&s)
	if s.Category != "pending_recalculation" {
		t.Fatal(s)
	}
	s.Main10 = &n
	s.Main20 = &n
	s.Dirty = true
	Classify(&s)
	if s.Category != "pending_recalculation" {
		t.Fatal(s)
	}
	s.Dirty = false
	Classify(&s)
	if s.Category != "resolved" {
		t.Fatal(s)
	}
	s.Delisted = &start
	Classify(&s)
	if s.Category != "terminated" {
		t.Fatal(s)
	}
}
func TestExchangeDateParsing(t *testing.T) {
	for _, v := range []string{"115/10/07", "115年10月7日", "1151007", "20261007", "2026-10-07"} {
		d := parseDate(v)
		if d == nil || *d != "2026-10-07" {
			t.Fatal(v, d)
		}
	}
	if parseDate("115/13/99") != nil {
		t.Fatal("accepted invalid date")
	}
}

func TestAuditSuspensionBoundaries(t *testing.T) {
	start, resume := "2026-11-26", "2026-12-07"
	for _, ev := range []Event{
		{Kind: "suspension", Observed: "2026-12-02"},
		{Kind: "suspension", Observed: "2026-12-02", Start: &start},
		{Kind: "suspension", Observed: "2026-12-02", Start: &start, Resume: &resume, Evidence: map[string]any{"stop_through": "2026-12-02"}},
	} {
		s := Snapshot{Date: "2026-12-04", Gaps: []Gap{{Date: "2026-12-03", Broker: true}}, Events: []Event{ev}}
		Classify(&s)
		if s.Category == "suspended" {
			t.Fatal(ev, s.Category)
		}
	}
}
