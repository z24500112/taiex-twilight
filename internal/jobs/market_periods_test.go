package jobs

import (
	"context"
	"os"
	"testing"
)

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

// The list gives a stock's present market for all of its past; where the
// company's listing date is known, what it says of the days before is left out.
func TestPeriodsSinceListing(t *testing.T) {
	day := func(s string) *string { return &s }
	all := []marketPeriod{{"twse", "1900-01-01", day("2023-06-30")}, {"twse", "2023-07-01", nil}}
	samePeriods(t, periodsSinceListing(all, nil), "twse 1900-01-01 2023-06-30", "twse 2023-07-01 open")
	samePeriods(t, periodsSinceListing(all, day("2021-11-15")), "twse 2021-11-15 2023-06-30", "twse 2023-07-01 open")
	samePeriods(t, periodsSinceListing(all, day("2023-10-20")), "twse 2023-10-20 open")
	samePeriods(t, periodsSinceListing([]marketPeriod{{"emerging", "1900-01-01", day("2025-01-15")}, {"tpex", "2025-01-16", nil}}, day("2025-01-17")), "tpex 2025-01-17 open")
}

// Migration 094 on 2254, listed on 2023-10-20 with its emerging days marked
// as the TWSE's, 4749, whose emerging days are known but for the last, and
// 2330, which it leaves alone.
func TestEmergingBeforeListing(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2254','巨鎧精密','twse','stock'),('4749','新應材','tpex','stock'),('2330','台積電','twse','stock');
 INSERT INTO market_periods(symbol,market,from_date,to_date,source) VALUES('2254','twse','1900-01-01','2023-06-30','finmind'),('2254','twse','2023-07-01',NULL,'finmind'),
  ('4749','emerging','1900-01-01','2025-01-15','finmind'),('4749','tpex','2025-01-16',NULL,'finmind'),('2330','twse','1900-01-01',NULL,'finmind');
 INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) VALUES('2254','2022-06-01',100,105,98,103,1000,'twse','finmind',1),('2254','2023-10-20',200,210,190,205,1000,'twse','finmind',1),
  ('4749','2025-01-16',500,520,490,510,1000,'tpex','finmind',1),('2330','2022-06-01',500,520,490,510,1000,'twse','finmind',1);
 INSERT INTO prices(symbol,date,previous_average,high,low,close,volume,market,source,revision) VALUES('4749','2025-01-15',480,520,490,500,1000,'emerging','finmind',1)`); err != nil {
		t.Fatal(err)
	}
	script, err := os.ReadFile("../store/migrations/094_emerging_before_listing.sql")
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := s.DB.Exec(ctx, string(script)); err != nil {
			t.Fatal(err)
		}
		var prices, periods string
		if err := s.DB.QueryRow(ctx, `SELECT string_agg(concat_ws(' ',symbol,date,market,COALESCE(open::float8::text,'-'),COALESCE(previous_average::float8::text,'-')),'; ' ORDER BY symbol,date) FROM prices`).Scan(&prices); err != nil {
			t.Fatal(err)
		}
		if err := s.DB.QueryRow(ctx, `SELECT string_agg(concat_ws(' ',symbol,market,from_date,COALESCE(to_date::text,'open')),'; ' ORDER BY symbol,from_date) FROM market_periods`).Scan(&periods); err != nil {
			t.Fatal(err)
		}
		if want := "2254 2022-06-01 emerging - 100; 2254 2023-10-20 twse 200 -; 2330 2022-06-01 twse 500 -; 4749 2025-01-15 emerging - 480; 4749 2025-01-16 emerging - 500"; prices != want {
			t.Fatalf("prices\n%s\n%s", prices, want)
		}
		if want := "2254 emerging 1900-01-01 2023-10-19; 2254 twse 2023-10-20 open; 2330 twse 1900-01-01 open; 4749 emerging 1900-01-01 2025-01-16; 4749 tpex 2025-01-17 open"; periods != want {
			t.Fatalf("periods\n%s\n%s", periods, want)
		}
	}
}
