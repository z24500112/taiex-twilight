package analysis

import (
	"fmt"
	"testing"
)

func TestIntervalRankingIsNotDailyTop15Sum(t *testing.T) {
	days := []ChipDay{}
	detail := map[string]BranchDay{}
	for i := 0; i < 20; i++ {
		date := fmt.Sprintf("2026-10-%02d", i+1)
		days = append(days, ChipDay{Date: date, HasPrice: true, Issued: Ptr(1000000), Volume: Ptr(100000), Broker: Ptr(1500)})
		d := BranchDay{Date: date, Complete: true, Revision: int64(i + 1)}
		for j := 0; j < 16; j++ {
			buy := 100.0
			if j == i%16 {
				buy = 99
			}
			d.Branches = append(d.Branches, BranchNet{ID: fmt.Sprintf("b%02d", j), Buy: buy})
		}
		detail[date] = d
	}
	w := RankBrokerInterval(days, detail, "stock", "", 19, 20)
	if w.NetShares == nil || *w.NetShares == 30000 || len(w.Buyers) != 15 || w.Ratio == nil || w.Concentration == nil {
		t.Fatal(w)
	}
	if w.Buyers[0].ID != "b04" {
		t.Fatal("deterministic tie", w.Buyers)
	}
	for _, n := range []int{1, 5, 10, 20} {
		w := RankBrokerInterval(days, detail, "stock", "", 19, n)
		if w.Status != "complete" || w.To != days[19].Date || w.From != days[20-n].Date {
			t.Fatal(w)
		}
	}
	d := detail[days[18].Date]
	d.Complete = false
	detail[d.Date] = d
	if w := RankBrokerInterval(days, detail, "stock", "", 19, 5); w.NetShares != nil || len(w.MissingDates) != 1 {
		t.Fatal("gap", w)
	}
	d.Complete = true
	d.Revision = 99
	detail[d.Date] = d
	if w := RankBrokerInterval(days, detail, "etf", "", 19, 5); w.Ratio != nil || w.NetShares == nil || w.Revision != 99 {
		t.Fatal("revision/ETF", w)
	}
	days[19].Issued = nil
	if w := RankBrokerInterval(days, detail, "stock", "", 19, 5); w.Status != "missing_shares" || w.NetShares == nil {
		t.Fatal(w)
	}
	if w := RankBrokerInterval(days, detail, "stock", "2026-10-19", 19, 5); w.Status != "new_listing" {
		t.Fatal(w)
	}
}

func TestIntervalCaseSensitiveIDsAndFewerBranches(t *testing.T) {
	days := []ChipDay{{Date: "2026-11-11", Issued: Ptr(10000), HasPrice: true, Volume: Ptr(1000)}}
	detail := map[string]BranchDay{days[0].Date: {Complete: true, Branches: []BranchNet{{ID: "A", Buy: 100.5}, {ID: "a", Sell: 40.25}, {ID: "zero", Buy: 1, Sell: 1}}}}
	w := RankBrokerInterval(days, detail, "stock", "", 0, 1)
	if *w.NetShares != 60.25 || len(w.Buyers) != 1 || len(w.Sellers) != 1 || w.Sellers[0].ID != "a" {
		t.Fatal(w)
	}
	if RankBrokerInterval(days, detail, "stock", "", 0, 5).Status != "insufficient_history" {
		t.Fatal("warmup")
	}
}
