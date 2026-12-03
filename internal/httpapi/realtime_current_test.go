package httpapi

import "testing"

func TestCurrentQuoteDateBoundary(t *testing.T) {
	rows := []map[string]any{
		{"symbol": "current", "trading_date": "2026-11-06", "source_time": "2026-11-05T16:00:00Z", "change_rate": 0},
		{"symbol": "previous", "trading_date": "2026-11-05", "source_time": "2026-11-05T15:59:59Z", "fetched_at": "2026-11-06T09:01:00+08:00"},
		{"symbol": "mismatch", "trading_date": "2026-11-06", "source_time": "2026-11-05T15:59:59Z"},
		{"symbol": "future", "trading_date": "2026-11-07", "source_time": "2026-11-07T09:00:00+08:00"},
		{"symbol": "invalid", "trading_date": "2026-11-06", "source_time": "bad"},
	}
	got, excluded := currentQuoteRows(rows, "2026-11-06")
	if len(got) != 1 || excluded != 4 || got[0]["symbol"] != "current" || got[0]["change_rate"] != 0 {
		t.Fatal(got, excluded)
	}
	got, _ = currentQuoteRows(rows[:1], "2026-11-07")
	if len(got) != 0 {
		t.Fatal("previous session carried into next day")
	}
}
