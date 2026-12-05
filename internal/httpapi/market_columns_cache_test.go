package httpapi

import (
	"testing"
	"time"
)

// Expired market columns leave the cache at the next sweep; fresh ones stay.
func TestMarketColumnSweepDropsExpiredEntries(t *testing.T) {
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	marketColumnSweep.Lock()
	marketColumnSweep.next = time.Time{}
	marketColumnSweep.Unlock()
	marketColumnCache.Store("old|2026-12-04", marketColumnEntry{expires: now.Add(-time.Second)})
	marketColumnCache.Store("new|2026-12-04", marketColumnEntry{expires: now.Add(time.Minute)})
	defer marketColumnCache.Delete("new|2026-12-04")
	sweepMarketColumns(now)
	if _, ok := marketColumnCache.Load("old|2026-12-04"); ok {
		t.Fatal("expired entry kept")
	}
	if _, ok := marketColumnCache.Load("new|2026-12-04"); !ok {
		t.Fatal("fresh entry removed")
	}
	// The next sweep waits five minutes.
	marketColumnCache.Store("old|2026-12-03", marketColumnEntry{expires: now.Add(-time.Second)})
	defer marketColumnCache.Delete("old|2026-12-03")
	sweepMarketColumns(now.Add(time.Minute))
	if _, ok := marketColumnCache.Load("old|2026-12-03"); !ok {
		t.Fatal("swept again within five minutes")
	}
}
