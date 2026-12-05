package httpapi

import (
	"testing"
	"time"
)

// Market columns that expired are still shown while they are read again, for
// marketColumnStale; older ones leave the cache at the next sweep.
func TestMarketColumnSweepDropsExpiredEntries(t *testing.T) {
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	marketColumnSweep.Lock()
	marketColumnSweep.next = time.Time{}
	marketColumnSweep.Unlock()
	marketColumnCache.Store("old|2026-12-04", marketColumnEntry{expires: now.Add(-marketColumnStale - time.Second)})
	marketColumnCache.Store("stale|2026-12-04", marketColumnEntry{expires: now.Add(-time.Second)})
	marketColumnCache.Store("new|2026-12-04", marketColumnEntry{expires: now.Add(time.Minute)})
	defer marketColumnCache.Delete("new|2026-12-04")
	defer marketColumnCache.Delete("stale|2026-12-04")
	sweepMarketColumns(now)
	if _, ok := marketColumnCache.Load("old|2026-12-04"); ok {
		t.Fatal("entry past its stale period kept")
	}
	if _, ok := marketColumnCache.Load("stale|2026-12-04"); !ok {
		t.Fatal("recently expired entry removed before it is read again")
	}
	if _, ok := marketColumnCache.Load("new|2026-12-04"); !ok {
		t.Fatal("fresh entry removed")
	}
	// The next sweep waits five minutes.
	marketColumnCache.Store("old|2026-12-03", marketColumnEntry{expires: now.Add(-marketColumnStale - time.Second)})
	defer marketColumnCache.Delete("old|2026-12-03")
	sweepMarketColumns(now.Add(time.Minute))
	if _, ok := marketColumnCache.Load("old|2026-12-03"); !ok {
		t.Fatal("swept again within five minutes")
	}
}
