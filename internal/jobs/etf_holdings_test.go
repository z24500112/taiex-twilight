package jobs

import (
	"context"
	"os"
	"testing"
	"time"

	"twstock/internal/provider"
)

// MOPS's reports of the listed ETFs' quarterly holdings (passive, active) are
// imported a quarter of a report a call, newest first, from 2021 Q4. A recent
// quarter without funds waits a day; an older one has none for good.
func TestSyncETFQuarterHoldings(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	page, err := os.ReadFile("../provider/testdata/mops-t78sb04-11503.html")
	if err != nil {
		t.Fatal(err)
	}
	asked := []string{}
	old := etfQuarterHoldingsPage
	t.Cleanup(func() { etfQuarterHoldingsPage = old })
	etfQuarterHoldingsPage = func(_ context.Context, _ *provider.Official, report string, year, season int) ([]byte, error) {
		asked = append(asked, report+" "+time.Date(year+1911, time.Month(season*3), 1, 0, 0, 0, 0, time.UTC).Format("2006-01"))
		if report == "passive" && year == 115 && season == 3 {
			return page, nil
		}
		return []byte(`<html><body>查無符合條件之資料</body></html>`), nil
	}
	w := Worker{S: s}
	now := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	status := func(quarter, report string) (bool, string, bool) {
		var imported, waiting bool
		var message string
		s.DB.QueryRow(ctx, `SELECT imported_at IS NOT NULL,COALESCE(error,''),next_attempt>now()+interval '23 hours' FROM etf_quarter_imports WHERE quarter_end=$1 AND report=$2`, quarter, report).Scan(&imported, &message, &waiting)
		return imported, message, waiting
	}
	if err = w.syncETFQuarterHoldings(ctx, now); err != nil {
		t.Fatal(err)
	}
	var quarters, rows int
	var ratio float64
	s.DB.QueryRow(ctx, `SELECT count(*),COALESCE(sum(row_count),0) FROM etf_quarter_imports`).Scan(&quarters, &rows)
	s.DB.QueryRow(ctx, `SELECT ratio FROM etf_quarter_holdings WHERE quarter_end='2026-09-30' AND report='passive' AND fund='元大台灣卓越50證券投資信託基金' AND symbol='3665'`).Scan(&ratio)
	// 2021 Q4 to 2026 Q3 of both reports: 2026 Q4 ends after 2026-11-10.
	if quarters != 40 || rows < 100 || ratio != 0.43 || len(asked) != 1 || asked[0] != "passive 2026-09" {
		t.Fatal(quarters, rows, ratio, asked)
	}
	// The active report of the same quarter has no funds yet: a day later.
	if err = w.syncETFQuarterHoldings(ctx, now); err != nil {
		t.Fatal(err)
	}
	if imported, _, waiting := status("2026-09-30", "active"); imported || !waiting || asked[1] != "active 2026-09" {
		t.Fatal("recent empty quarter", imported, waiting, asked)
	}
	// 2026 Q2 ended over 120 days ago: no funds for good.
	if err = w.syncETFQuarterHoldings(ctx, now); err != nil {
		t.Fatal(err)
	}
	if imported, message, _ := status("2026-06-30", "passive"); !imported || message != "這一季沒有基金" || asked[2] != "passive 2026-06" {
		t.Fatal("older empty quarter", imported, message, asked)
	}
	// A page of another quarter is recorded as an error, not saved.
	etfQuarterHoldingsPage = func(context.Context, *provider.Official, string, int, int) ([]byte, error) { return page, nil }
	if err = w.syncETFQuarterHoldings(ctx, now); err == nil {
		t.Fatal("another quarter's page saved")
	}
	if imported, message, _ := status("2026-06-30", "active"); imported || message == "" {
		t.Fatal("no error recorded", imported, message)
	}
}
