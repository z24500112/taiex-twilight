package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/provider"
)

func TestChipHistoryScopeResumePriorityAndCapacity(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES
 ('A','歷史股','twse','stock','2020-01-01','2026-10-05'),('B','新掛牌','tpex','stock','2026-10-06',NULL),('C','轉板','twse','stock','2026-10-06',NULL),('D','基金','twse','etf','2020-01-01',NULL);
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('A','2026-10-02',1000,'twse','test',1),('B','2026-10-06',1000,'tpex','test',1),('C','2026-10-02',1000,'tpex','test',1),('C','2026-10-06',1000,'twse','test',1),('D','2026-10-02',1000,'twse','test',1);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('C','2026-10-06',1,1);
 INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,checked_at) VALUES('D','TaiwanStockTradingDailyReport','2026-10-02','2026-10-02','finmind','no_data',0,'2026-11-10');`)
	if e != nil {
		t.Fatal(e)
	}
	ids, e := QueueChipHistory(ctx, s, "2026-09-04", "2026-10-06")
	if e != nil || len(ids) != 4 {
		t.Fatal(ids, e)
	}
	again, e := QueueChipHistory(ctx, s, "2026-09-04", "2026-10-06")
	if e != nil || !reflect.DeepEqual(ids, again) {
		t.Fatal("not idempotent", again, e)
	}
	for _, id := range ids {
		var b []byte
		j := job{ID: id, Kind: "datasets"}
		if e = s.DB.QueryRow(ctx, `SELECT params FROM jobs WHERE id=$1`, id).Scan(&b); e != nil {
			t.Fatal(e)
		}
		json.Unmarshal(b, &j.Params)
		if e = w.prepareChipHistory(ctx, j); e != nil {
			t.Fatal(e)
		}
		if e = w.prepareChipHistory(ctx, j); e != nil {
			t.Fatal("resume", e)
		}
	}
	var targets []string
	if e = s.DB.QueryRow(ctx, `SELECT array_agg(symbol||':'||start_date::text ORDER BY symbol,start_date) FROM job_items WHERE dataset='TaiwanStockTradingDailyReport'`).Scan(&targets); e != nil {
		t.Fatal(e)
	}
	want := []string{"A:2026-10-02", "B:2026-10-06", "C:2026-10-02", "D:2026-10-02"}
	if !reflect.DeepEqual(targets, want) {
		t.Fatal("all instruments/lifetime/transfer/known missing", targets)
	}
	daily, e := s.Queue(ctx, "daily", Params{End: "2026-10-06"}, nil)
	if e != nil {
		t.Fatal(e)
	}
	picked, e := w.claim(ctx)
	if e != nil || picked.ID != daily {
		t.Fatal("daily starved", picked, e)
	}
	picked, e = w.claim(ctx)
	if e != nil || picked.Params.Purpose != "chip-history-core" {
		t.Fatal("core must precede branch history", picked, e)
	}
	if e = w.chipHistoryCapacity(ctx); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('chip-history-max-db-bytes','1')`); e != nil {
		t.Fatal(e)
	}
	var pe *provider.Error
	if e = w.chipHistoryCapacity(ctx); !errors.As(e, &pe) || pe.Kind != "capacity" {
		t.Fatal("capacity guard", e)
	}
	loc, _ := time.LoadLocation("Asia/Taipei")
	now := time.Date(2026, 10, 6, 19, 0, 0, 0, loc)
	if e = w.scheduleChipMarket(ctx, now); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('chip-history-enabled','true')`); e != nil {
		t.Fatal(e)
	}
	if e = w.scheduleChipMarket(ctx, now); e != nil {
		t.Fatal(e)
	}
	if e = w.scheduleChipMarket(ctx, now); e != nil {
		t.Fatal(e)
	}
	var count int
	if e = s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE params->>'purpose'='chip-market-daily'`).Scan(&count); e != nil || count != 2 {
		t.Fatal("daily maintenance duplicate/scope", count, e)
	}
	// A machine off for more than a week must catch up from its last scheduled
	// session. Each new job also revisits a week for late price publications.
	if _, e = s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('B','2026-10-08',1000,'tpex','test',1)`); e != nil {
		t.Fatal(e)
	}
	if e = w.scheduleChipMarket(ctx, now.AddDate(0, 0, 30)); e != nil {
		t.Fatal(e)
	}
	var start string
	if e = s.DB.QueryRow(ctx, `SELECT params->>'start' FROM jobs WHERE params->>'purpose'='chip-market-daily' AND params->>'end'='2026-10-08'`).Scan(&start); e != nil || start != "2026-10-01" {
		t.Fatal("missed offline/late-data catchup", start, e)
	}
}

func TestBranchArchiveLosslessRankingAndRevision(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('2330','測試','twse')`); e != nil {
		t.Fatal(e)
	}
	d, _ := provider.Lookup("TaiwanStockTradingDailyReport")
	rows := []map[string]any{
		{"date": "2026-10-02", "stock_id": "2330", "securities_trader_id": "A", "securities_trader": "甲", "price": 100., "buy": 999., "sell": 50.},
		{"date": "2026-10-02", "stock_id": "2330", "securities_trader_id": "A", "securities_trader": "甲", "price": 101., "buy": 502., "sell": 50.},
		{"date": "2026-10-02", "stock_id": "2330", "securities_trader_id": "a", "securities_trader": "乙", "price": 101., "buy": 500., "sell": 1200.},
	}
	if e := w.saveExtended(ctx, d, "2330", "2026-10-02", rows); e != nil {
		t.Fatal(e)
	}
	raw, e := s.BranchRaw(ctx, "2330", "2026-10-02")
	if e != nil || !reflect.DeepEqual(raw, rows) {
		t.Fatal("lossless price detail", raw, e)
	}
	days, e := s.BranchDays(ctx, "2330", "2026-10-02", "2026-10-02")
	if e != nil {
		t.Fatal(e)
	}
	volume := 10000.
	issued := 1000000.
	input := []analysis.ChipDay{{Date: "2026-10-02", HasPrice: true, Volume: &volume, Issued: &issued}}
	exact := analysis.RankBrokerIntervalRounded(input, days, "stock", "", 0, 1, false)
	lots := analysis.RankBrokerIntervalRounded(input, days, "stock", "", 0, 1, true)
	if exact.NetShares == nil || *exact.NetShares != 701 || lots.NetShares == nil || *lots.NetShares != 0 {
		t.Fatal("archive ranking/rounding", exact, lots)
	}
	if e = w.saveExtended(ctx, d, "2330", "2026-10-02", rows); e != nil {
		t.Fatal(e)
	}
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM broker_branch_archives`).Scan(&count)
	if count != 1 {
		t.Fatal("identical archive duplicated", count)
	}
	rows[0]["buy"] = 2000.
	if e = w.saveExtended(ctx, d, "2330", "2026-10-02", rows); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM broker_branch_archives`).Scan(&count)
	if count != 2 {
		t.Fatal("old revision lost", count)
	}
	rows[0]["sell"] = "bad"
	if e = w.saveExtended(ctx, d, "2330", "2026-10-02", rows); e == nil {
		t.Fatal("malformed archived")
	}
	raw, e = s.BranchRaw(ctx, "2330", "2026-10-02")
	if e != nil || raw[0]["buy"] != 2000. || raw[0]["sell"] != 50. {
		t.Fatal("failed update lost history", raw, e)
	}
	if e = w.saveExtended(ctx, d, "2330", "2026-10-05", nil); e != nil {
		t.Fatal(e)
	}
	days, e = s.BranchDays(ctx, "2330", "2026-10-05", "2026-10-05")
	if e != nil || len(days) != 0 {
		t.Fatal("empty response treated as zero", days, e)
	}
}

func TestChipHistoryRetainsExistingCoreOnPartialResponse(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	_, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('2330','測試','twse');
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('2330','2026-10-02',1000,'twse','test',1),('2330','2026-10-05',1000,'twse','test',1);
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) VALUES('2330','2026-10-02',100,20,30,10,'test',1),('2330','2026-10-05',NULL,NULL,30,10,'test',1);`)
	if e != nil {
		t.Fatal(e)
	}
	d, _ := provider.Lookup("TaiwanStockInstitutionalInvestorsBuySell")
	rows := []map[string]any{{"date": "2026-10-02", "name": "Foreign_Investor", "buy": 999., "sell": 0.}, {"date": "2026-10-05", "name": "Foreign_Investor", "buy": 999., "sell": 0.}}
	if e = w.saveMissingChipCore(ctx, d, "2330", rows); e != nil {
		t.Fatal(e)
	}
	var trust int
	var foreign *int
	if e = s.DB.QueryRow(ctx, `SELECT foreign_buy,trust_buy FROM institutional WHERE date='2026-10-05'`).Scan(&foreign, &trust); e != nil || foreign != nil || trust != 30 {
		t.Fatal("partial response overwrote existing participant", foreign, trust, e)
	}
	rows = append(rows, map[string]any{"date": "2026-10-05", "name": "Investment_Trust", "buy": 30., "sell": 10.})
	if e = w.saveMissingChipCore(ctx, d, "2330", rows); e != nil {
		t.Fatal(e)
	}
	if e = s.DB.QueryRow(ctx, `SELECT foreign_buy FROM institutional WHERE date='2026-10-02'`).Scan(&foreign); e != nil || foreign == nil || *foreign != 100 {
		t.Fatal("complete existing day overwritten", foreign, e)
	}
	if e = s.DB.QueryRow(ctx, `SELECT foreign_buy FROM institutional WHERE date='2026-10-05'`).Scan(&foreign); e != nil || foreign == nil || *foreign != 999 {
		t.Fatal("gap not filled", foreign, e)
	}
}
