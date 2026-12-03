package jobs

import (
	"context"
	"testing"
	"twstock/internal/provider"
)

func TestBrokerPricesRequireUniqueTradeAttribution(t *testing.T) {
	totals := []provider.BrokerShares{{ID: "A", Buy: 50000, Sell: 51000}, {ID: "B", Buy: 50000, Sell: 50000}, {ID: "C", Buy: 1000}}
	trades := []branchTick{{332600, 50000}, {332600, 50000}, {332800, 1000}}
	got := verifiedPriceLevels("00842B", "2022-08-31", totals, trades)
	if len(got) != 4 || got[1]["price"] != 33.28 || got[1]["sell"] != int64(1000) || got[3]["buy"] != int64(1000) {
		t.Fatal(got)
	}
	ambiguous := []provider.BrokerShares{{ID: "A", Buy: 1000, Sell: 1000}, {ID: "B", Buy: 1000, Sell: 1000}}
	if got := verifiedPriceLevels("X", "D", ambiguous, []branchTick{{10000, 1000}, {20000, 1000}}); len(got) > 0 {
		t.Fatal("invented price", got)
	}
}
func TestHistoricalBranchGapKeepsRetryingAndEvidenceIsFenced(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s}
	const day = "2022-09-30"
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('A','A','tpex','etf'),('B','B','tpex','stock'),('C','C','tpex','stock');
 INSERT INTO prices(symbol,date,volume,amount,market,source,revision) VALUES('B','2022-09-30',0,0,'tpex','official',1);
 INSERT INTO jobs(id,kind,state,params) VALUES(51,'datasets','running','{"purpose":"chip-history"}');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,execution_id,lease_until) SELECT 51,s,'TaiwanStockTradingDailyReport','2022-09-30','2022-09-30','running','test',now()+interval '5 minutes' FROM unnest(ARRAY['A','B','C']) s`)
	if err != nil {
		t.Fatal(err)
	}
	j := job{ID: 51, Kind: "datasets", Params: Params{Purpose: chipHistoryPurpose}}
	for _, sym := range []string{"A", "B", "C"} {
		it := downloadItem{Symbol: sym, Dataset: branchReport, Start: day, End: day, Attempts: 1, Token: "test"}
		if err = s.DB.QueryRow(ctx, "SELECT id FROM job_items WHERE symbol=$1", sym).Scan(&it.ID); err != nil {
			t.Fatal(err)
		}
		status := "partial"
		if sym == "A" {
			ev := branchEvidence{URL: "test", Volume: 2000, Amount: 22000, Totals: []provider.BrokerShares{{ID: "D", Name: "Dealer", Buy: 2000, Sell: 2000}}, Ticks: []branchTick{{110000, 2000}}, Levels: []map[string]any{}}
			stale := it
			stale.Token = "expired"
			if err = w.finishBranchEvidence(ctx, j, stale, status, "historical", &ev, 0); err != nil {
				t.Fatal(err)
			}
			var n int
			if err = s.DB.QueryRow(ctx, "SELECT count(*) FROM broker_branch_supplements").Scan(&n); err != nil || n != 0 {
				t.Fatal(n, err)
			}
			err = w.finishBranchEvidence(ctx, j, it, status, "historical", &ev, 0)
			status = "pending"
		} else {
			err = w.missingBranch(ctx, j, it, nil, 0)
			status = "no_trades"
			if sym == "C" {
				status = "pending"
			}
		}
		if err != nil {
			t.Fatal(err)
		}
		var actual string
		if err = s.DB.QueryRow(ctx, "SELECT state FROM job_items WHERE id=$1", it.ID).Scan(&actual); err != nil || actual != status {
			t.Fatal(sym, actual, err)
		}
	}
	data, err := s.BranchDays(ctx, "A", day, day)
	if err != nil || !data[day].Complete || len(data[day].Branches) != 1 || data[day].Branches[0].Buy != 2000 {
		t.Fatal(data, err)
	}
	raw, err := s.BranchRaw(ctx, "A", day)
	if err != nil || len(raw) != 0 {
		t.Fatal(raw, err)
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO broker_branch_days(symbol,date,revision,row_count) VALUES('A','2022-09-30',42,1);
 INSERT INTO broker_branch_daily(symbol,date,revision,branch_id,name,buy,sell) VALUES('A','2022-09-30',42,'O','original',3000,0)`)
	if err != nil {
		t.Fatal(err)
	}
	data, err = s.BranchDays(ctx, "A", day, day)
	if err != nil || len(data[day].Branches) != 1 || data[day].Branches[0].ID != "O" {
		t.Fatal("original should supersede fallback", data, err)
	}
}
