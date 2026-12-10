package jobs

import (
	"context"
	"os"
	"testing"
	"time"

	"twstock/internal/provider"
)

// MOPS's report of the listed ETFs' quarterly holdings is imported a quarter
// a call, newest first, from 2021 Q4; a quarter not published yet waits a day.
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
	etfQuarterHoldingsPage = func(_ context.Context, _ *provider.Official, year, season int) ([]byte, error) {
		asked = append(asked, time.Date(year+1911, time.Month(season*3), 1, 0, 0, 0, 0, time.UTC).Format("2006-01"))
		if year == 115 && season == 3 {
			return page, nil
		}
		return []byte(`<html><body>查無符合條件之資料</body></html>`), nil
	}
	w := Worker{S: s}
	now := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	if err = w.syncETFQuarterHoldings(ctx, now); err != nil {
		t.Fatal(err)
	}
	var quarters, imported, rows int
	var ratio float64
	s.DB.QueryRow(ctx, `SELECT count(*),count(imported_at),COALESCE(sum(row_count),0) FROM etf_quarter_imports`).Scan(&quarters, &imported, &rows)
	s.DB.QueryRow(ctx, `SELECT ratio FROM etf_quarter_holdings WHERE quarter_end='2026-09-30' AND fund='元大台灣卓越50證券投資信託基金' AND symbol='3665'`).Scan(&ratio)
	// 2021 Q4 to 2026 Q3: 2026 Q4 ends after 2026-11-10.
	if quarters != 20 || imported != 1 || rows < 100 || ratio != 0.43 || len(asked) != 1 || asked[0] != "2026-09" {
		t.Fatal(quarters, imported, rows, ratio, asked)
	}
	// The next call takes the quarter before; an unpublished one waits a day.
	if err = w.syncETFQuarterHoldings(ctx, now); err != nil {
		t.Fatal(err)
	}
	var waiting bool
	s.DB.QueryRow(ctx, `SELECT next_attempt>now()+interval '23 hours' AND imported_at IS NULL FROM etf_quarter_imports WHERE quarter_end='2026-06-30'`).Scan(&waiting)
	if len(asked) != 2 || asked[1] != "2026-06" || !waiting {
		t.Fatal("unpublished quarter", asked, waiting)
	}
	// A page of another quarter is recorded as an error, not saved.
	etfQuarterHoldingsPage = func(context.Context, *provider.Official, int, int) ([]byte, error) { return page, nil }
	if err = w.syncETFQuarterHoldings(ctx, now); err == nil {
		t.Fatal("another quarter's page saved")
	}
	var message string
	s.DB.QueryRow(ctx, `SELECT COALESCE(error,'') FROM etf_quarter_imports WHERE quarter_end='2026-03-31'`).Scan(&message)
	if message == "" {
		t.Fatal("no error recorded")
	}
}
