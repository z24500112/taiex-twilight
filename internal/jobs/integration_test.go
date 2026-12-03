package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/url"
	"os"
	"testing"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

func testStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, e := pgxpool.New(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	schema := fmt.Sprintf("twstock_jobs_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = admin.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, e := store.Open(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.DB.Close(); admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return s
}
func TestIngestionRevisionsAndAnalysis(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	_, e := s.DB.Exec(ctx, "INSERT INTO instruments(symbol,name,market) VALUES('2330','fixture','twse'),('7777','emerging fixture','emerging')")
	if e != nil {
		t.Fatal(e)
	}
	prices, trust, shares, broker := []map[string]any{}, []map[string]any{}, []map[string]any{}, []map[string]any{}
	dates := []string{}
	date, _ := time.Parse("2006-01-02", "2026-01-05")
	for i := 0; i < 25; i++ {
		for date.Weekday() == time.Saturday || date.Weekday() == time.Sunday {
			date = date.AddDate(0, 0, 1)
		}
		d := date.Format("2006-01-02")
		dates = append(dates, d)
		if _, e = s.DB.Exec(ctx, "INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1,true,'test')", d); e != nil {
			t.Fatal(e)
		}
		prices = append(prices, map[string]any{"date": d, "open": 100., "max": 110., "min": 90., "close": 105., "Trading_Volume": 100., "Trading_money": 10000., "spread": 5.})
		trust = append(trust, map[string]any{"date": d, "name": "Investment_Trust", "buy": 30., "sell": 0.})
		shares = append(shares, map[string]any{"date": d, "NumberOfSharesIssued": 10000.})
		broker = append(broker, map[string]any{"date": d, "top_buy_volume": 50., "top_sell_volume": 10., "top_k": 15.})
		date = date.AddDate(0, 0, 1)
	}
	for ds, rows := range map[string][]map[string]any{"prices": prices, "institutions": trust, "shares": shares, "broker": broker} {
		if e = w.saveDataset(ctx, "2330", ds, rows); e != nil {
			t.Fatal(e)
		}
	}
	if e = w.Analyze(ctx, "2330", "finmind", 0, "", ""); e != nil {
		t.Fatal(e)
	}
	var signal string
	var metrics []byte
	e = s.DB.QueryRow(ctx, "SELECT list_signal,metrics FROM signals WHERE symbol='2330' AND date=$1 ORDER BY revision DESC LIMIT 1", dates[24]).Scan(&signal, &metrics)
	if e != nil || signal != "launch" {
		t.Fatal(signal, e)
	}
	var m analysis.Metrics
	json.Unmarshal(metrics, &m)
	if m.E == nil || *m.E != .015 || m.F == nil || *m.F != .3 {
		t.Fatal("ratios", string(metrics))
	}
	var n1, n2 int64
	s.DB.QueryRow(ctx, "SELECT count(*) FROM signals").Scan(&n1)
	if e = w.saveDataset(ctx, "2330", "prices", prices); e != nil {
		t.Fatal(e)
	}
	if e = w.Analyze(ctx, "2330", "finmind", 0, "", ""); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM signals").Scan(&n2)
	if n1 != n2 {
		t.Fatalf("same input added signal revisions: %d %d", n1, n2)
	}
	// The latest effective share count changes only the final date; older denominators stay untouched.
	if e = w.saveDataset(ctx, "2330", "shares", []map[string]any{{"date": dates[24], "NumberOfSharesIssued": 20000.}}); e != nil {
		t.Fatal(e)
	}
	if e = w.Analyze(ctx, "2330", "finmind", 0, "", ""); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, "SELECT list_signal,metrics FROM signals WHERE symbol='2330' AND date=$1 ORDER BY revision DESC LIMIT 1", dates[24]).Scan(&signal, &metrics)
	json.Unmarshal(metrics, &m)
	if signal != "hold" || m.E == nil || *m.E != .0075 {
		t.Fatal(signal, string(metrics))
	}
	var archived int
	s.DB.QueryRow(ctx, "SELECT count(*) FROM raw_revisions WHERE dataset='shares'").Scan(&archived)
	if archived != 1 {
		t.Fatal("raw correction not preserved", archived)
	}
	// An explicit null in source data must invalidate the relevant rolling window.
	if e = w.saveDataset(ctx, "2330", "institutions", []map[string]any{{"date": dates[23], "name": "Investment_Trust", "buy": nil, "sell": 0.}}); e != nil {
		t.Fatal(e)
	}
	if e = w.Analyze(ctx, "2330", "finmind", 0, "", ""); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, "SELECT list_signal,metrics FROM signals WHERE symbol='2330' AND date=$1 ORDER BY revision DESC LIMIT 1", dates[24]).Scan(&signal, &metrics)
	json.Unmarshal(metrics, &m)
	if signal != "insufficient" || m.E != nil || m.F != nil {
		t.Fatal("missing converted to zero", signal, string(metrics))
	}
	// Emerging market open is a previous-day average and can be outside today's high/low.
	if e = w.saveDataset(ctx, "7777", "prices", []map[string]any{{"date": dates[24], "open": 200., "max": 110., "min": 90., "close": 100., "Trading_Volume": 100.}}); e != nil {
		t.Fatal(e)
	}
	var open, prev *float64
	s.DB.QueryRow(ctx, "SELECT open::float8,previous_average::float8 FROM prices WHERE symbol='7777'").Scan(&open, &prev)
	if open != nil || prev == nil || *prev != 200 {
		t.Fatal("emerging semantics", open, prev)
	}
}
func TestDailyUsesBatchAndOfficialDependencies(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	_, e := s.DB.Exec(ctx, "INSERT INTO instruments(symbol,name,market) VALUES('2330','上市','twse'),('8299','上櫃','tpex'),('7777','興櫃','emerging'); INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-10-27',true,'test')")
	if e != nil {
		t.Fatal(e)
	}
	id, e := s.Queue(ctx, "daily", Params{Start: "2026-10-27", End: "2026-10-27"}, nil)
	if e != nil {
		t.Fatal(e)
	}
	j := job{ID: id, Kind: "daily", Params: Params{Start: "2026-10-27", End: "2026-10-27"}}
	if e = w.prepareItems(ctx, j, "2026-10-27", false); e != nil {
		t.Fatal(e)
	}
	var items, individual, official int
	s.DB.QueryRow(ctx, "SELECT count(*),count(*) FILTER(WHERE symbol<>'') FROM job_items WHERE job_id=$1", id).Scan(&items, &individual)
	s.DB.QueryRow(ctx, "SELECT count(*) FROM jobs WHERE kind='official'").Scan(&official)
	if items != 3 || individual != 0 || official != 1 {
		t.Fatal(items, individual, official)
	}
}
