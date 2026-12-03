package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"
	"twstock/internal/provider"
	"twstock/internal/quality"
)

func TestOfficialListingLifecycle(t *testing.T) {
	s := testStore(t)
	w := &Worker{S: s}
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES
 ('1111','transfer','emerging','stock','2025-01-01'),('2222','end','tpex','stock','2025-01-01'),
 ('3333','missing or suspended','twse','stock','2025-01-01');
 INSERT INTO market_periods(symbol,market,from_date,source) VALUES('1111','emerging','2025-01-01','fixture');
 INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('2222','2026-11-12',100,10,'tpex','fixture',1);
 INSERT INTO official_listing_runs(date,state) VALUES('2026-11-15','running');`)
	if e != nil {
		t.Fatal(e)
	}
	snap := provider.ListingSnapshot{Date: "2026-11-15", Listings: []provider.Listing{
		{Symbol: "1111", Name: "transfer", Market: "tpex", Kind: "stock", Date: "2026-11-16", ISIN: "TW0001111003"},
		{Symbol: "4444", Name: "new", Market: "emerging", Kind: "stock", Date: "2026-11-15"},
		{Symbol: "5555", Name: "future", Market: "twse", Kind: "stock", Date: "2026-11-17"},
	}, Ends: []provider.ListingEnd{{Symbol: "1111", Market: "emerging", Date: "2026-11-16"}, {Symbol: "2222", Market: "tpex", Date: "2026-11-14"}}}
	if e = w.applyOfficialListings(ctx, snap); e != nil {
		t.Fatal(e)
	}
	check := func(q string, want int) {
		t.Helper()
		var n int
		if e := s.DB.QueryRow(ctx, q).Scan(&n); e != nil || n != want {
			t.Fatal(q, n, e)
		}
	}
	check(`SELECT count(*) FROM instruments WHERE symbol='1111' AND market='emerging' AND delisted_on IS NULL`, 1)
	check(`SELECT count(*) FROM instruments WHERE symbol='1111' AND isin IS NULL`, 1)
	check(`SELECT count(*) FROM instruments WHERE symbol='2222' AND delisted_on='2026-11-14'`, 1)
	check(`SELECT count(*) FROM instruments WHERE symbol='3333' AND delisted_on IS NULL`, 1)
	check(`SELECT count(*) FROM instruments WHERE symbol='5555' AND listed_on='2026-11-17'`, 1)
	check(`SELECT count(*) FROM prices WHERE symbol='2222'`, 1)
	if e = w.applyOfficialListings(ctx, snap); e != nil {
		t.Fatal(e)
	}
	check(`SELECT (value->>'total')::int FROM settings WHERE key='official_listing_audit'`, 2)
	check(`SELECT count(*) FROM instruments WHERE symbol IN ('4444','5555')`, 2)
	snap.Date = "2026-11-16"
	if e = w.applyOfficialListings(ctx, snap); e != nil {
		t.Fatal(e)
	}
	check(`SELECT count(*) FROM instruments WHERE symbol='1111' AND market='tpex' AND listed_on='2025-01-01' AND delisted_on IS NULL`, 1)
	check(`SELECT count(*) FROM instruments WHERE symbol='1111' AND isin='TW0001111003'`, 1)
	check(`SELECT count(*) FROM market_periods WHERE symbol='1111' AND market='emerging' AND to_date='2026-11-15'`, 1)
	check(`SELECT count(*) FROM market_periods WHERE symbol='1111' AND market='tpex' AND from_date='2026-11-16' AND to_date IS NULL`, 1)
	if e = w.saveDelisting(ctx, []map[string]any{{"stock_id": "1111", "stock_name": "transfer", "date": "2026-11-16"}}, "2021-01-01"); e != nil {
		t.Fatal(e)
	}
	date := "2026-11-16"
	if e = quality.SaveEvent(ctx, s, quality.Event{Symbol: "1111", Kind: "delisting", Start: &date, Observed: date, Source: "test", Key: "transfer", Reason: "old market ended"}); e != nil {
		t.Fatal(e)
	}
	check(`SELECT count(*) FROM instruments WHERE symbol='1111' AND delisted_on IS NULL`, 1)
	// Already completed day is a durable no-op, without making an HTTP request.
	now, _ := time.Parse("2006-01-02 15:04", "2026-11-15 08:00")
	if e = w.syncOfficialListings(ctx, now); e != nil {
		t.Fatal(e)
	}
	check(`SELECT attempts FROM official_listing_runs WHERE date='2026-11-15'`, 0)
	// Whole-transaction guard rejects a suspiciously truncated roster.
	snap.Date = "2026-11-17"
	snap.Listings = snap.Listings[:1]
	if e = w.applyOfficialListings(ctx, snap); e == nil {
		t.Fatal("truncation accepted")
	}
	check(`SELECT count(*) FROM prices WHERE symbol='2222'`, 1)
}

func TestOfficialListingRetryKeepsEvidence(t *testing.T) {
	s := testStore(t)
	w := &Worker{S: s}
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('official_listing_audit','{"as_of":"2026-11-14","total":2724}')`)
	if e != nil {
		t.Fatal(e)
	}
	now, _ := time.Parse("2006-01-02 15:04", "2026-11-15 08:00")
	calls := 0
	failed := func(context.Context, string) (provider.ListingSnapshot, error) {
		calls++
		return provider.ListingSnapshot{}, fmt.Errorf("source unavailable")
	}
	if e = w.runOfficialListings(ctx, now, failed); e == nil {
		t.Fatal("failure hidden")
	}
	if e = w.runOfficialListings(ctx, now, failed); e != nil {
		t.Fatal(e)
	}
	if calls != 1 {
		t.Fatal("retry ignored backoff")
	}
	var state, asof string
	if e = s.DB.QueryRow(ctx, `SELECT state FROM official_listing_runs WHERE date='2026-11-15'`).Scan(&state); e != nil || state != "failed" {
		t.Fatal(state, e)
	}
	s.DB.QueryRow(ctx, `SELECT value->>'as_of' FROM settings WHERE key='official_listing_audit'`).Scan(&asof)
	if asof != "2026-11-14" {
		t.Fatal("last successful evidence overwritten")
	}
	_, e = s.DB.Exec(ctx, `UPDATE official_listing_runs SET next_attempt=now()-interval '1 second'`)
	if e != nil {
		t.Fatal(e)
	}
	if e = w.runOfficialListings(ctx, now, failed); e == nil || calls != 2 {
		t.Fatal("failed attempt not retried", e, calls)
	}
}

// Optional replay of the saved public master against today's official evidence.
// All writes stay inside testStore's isolated schema, never the live database.
func TestOfficialListingSavedMaster(t *testing.T) {
	path := os.Getenv("LISTING_MASTER_FILE")
	if path == "" {
		t.Skip("opt-in official replay")
	}
	s := testStore(t)
	w := &Worker{S: s}
	ctx := context.Background()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	b = bytes.TrimPrefix(b, []byte{0xef, 0xbb, 0xbf})
	var rows []struct {
		Symbol, Name, Market, Kind string
		Listed                     *string `json:"listed_on"`
		Ended                      *string `json:"delisted_on"`
	}
	if e = json.Unmarshal(b, &rows); e != nil {
		t.Fatal(e)
	}
	for _, r := range rows {
		if _, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES($1,$2,$3,$4,$5,$6)`, r.Symbol, r.Name, r.Market, r.Kind, r.Listed, r.Ended); e != nil {
			t.Fatal(e)
		}
	}
	snap, e := provider.NewOfficial().ListingSnapshot(ctx, "2026-11-15")
	if e != nil {
		t.Fatal(e)
	}
	if e = w.applyOfficialListings(ctx, snap); e != nil {
		t.Fatal(e)
	}
	var current, historical, upcoming int
	e = s.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE (listed_on IS NULL OR listed_on<='2026-11-15') AND (delisted_on IS NULL OR delisted_on>'2026-11-15')),count(*) FILTER(WHERE delisted_on<='2026-11-15'),count(*) FILTER(WHERE listed_on>'2026-11-15') FROM instruments WHERE kind IN ('stock','etf')`).Scan(&current, &historical, &upcoming)
	if e != nil || current != 2724 || historical != 285 || upcoming != 3 {
		for _, r := range rows {
			if r.Ended == nil || r.Symbol == "8908" {
				var ended *string
				s.DB.QueryRow(ctx, "SELECT delisted_on::text FROM instruments WHERE symbol=$1", r.Symbol).Scan(&ended)
				if ended != nil && *ended <= "2026-11-15" {
					t.Log("unexpected end", r.Symbol, *ended)
					for _, ev := range snap.Ends {
						if ev.Symbol == r.Symbol {
							t.Logf("evidence %+v", ev)
						}
					}
				}
			}
		}
		t.Fatal(current, historical, upcoming, e)
	}
	var summary []byte
	s.DB.QueryRow(ctx, `SELECT value FROM settings WHERE key='official_listing_audit'`).Scan(&summary)
	t.Log(string(summary))
}
