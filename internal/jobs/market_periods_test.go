package jobs

import "testing"

func periodText(periods []marketPeriod) []string {
	out := make([]string, len(periods))
	for i, p := range periods {
		until := "open"
		if p.until != nil {
			until = *p.until
		}
		out[i] = p.market + " " + p.from + " " + until
	}
	return out
}

func samePeriods(t *testing.T, got []marketPeriod, want ...string) {
	t.Helper()
	text := periodText(got)
	if len(text) != len(want) {
		t.Fatalf("periods %v, want %v", text, want)
	}
	for i := range want {
		if text[i] != want[i] {
			t.Fatalf("periods %v, want %v", text, want)
		}
	}
}

func TestFinMindIndustryRowsAreOneListing(t *testing.T) {
	// 8028 on 2026-12-04: one row per industry category, both of that day.
	rows := []map[string]any{
		{"date": "2026-12-04", "type": "twse", "industry_category": "半導體業"},
		{"date": "2026-12-04", "type": "twse", "industry_category": "電子工業"},
	}
	samePeriods(t, finmindMarketPeriods(rows), "twse 1900-01-01 open")
}

func TestFinMindMarketTransfersEndTheEarlierListing(t *testing.T) {
	// 2237 moved from the emerging market to TWSE on 2026-08-11.
	rows := []map[string]any{
		{"date": "2026-08-10", "type": "emerging", "industry_category": "其他"},
		{"date": "2026-12-04", "type": "twse", "industry_category": "其他"},
		{"date": "2026-12-04", "type": "twse", "industry_category": "電子工業"},
	}
	samePeriods(t, finmindMarketPeriods(rows), "emerging 1900-01-01 2026-08-10", "twse 2026-08-11 open")
	samePeriods(t, finmindMarketPeriods(rows[:1]), "emerging 1900-01-01 open")
	samePeriods(t, finmindMarketPeriods(nil))
}
