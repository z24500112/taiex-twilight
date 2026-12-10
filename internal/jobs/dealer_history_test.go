package jobs

import (
	"context"
	"testing"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// The exchange's dealer tables are read newest day first; a holiday has
// none; only the site's stocks are kept; a cooldown waits.
func TestSyncDealerHistory(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`); err != nil {
		t.Fatal(err)
	}
	asked := []string{}
	old := twseDealerSummary
	t.Cleanup(func() { twseDealerSummary = old })
	twseDealerSummary = func(_ context.Context, _ *provider.Official, day time.Time) ([]provider.DealerTrade, error) {
		asked = append(asked, day.Format(time.DateOnly))
		switch len(asked) {
		case 1:
			return []provider.DealerTrade{{Symbol: "2330", Buy: 422000, Sell: 663000}, {Symbol: "03001P", Buy: 1, Sell: 0}}, nil
		case 2:
			return nil, nil
		}
		return nil, &store.SourceCooldownError{RetryAfter: time.Minute}
	}
	w := Worker{S: s}
	if err := w.syncDealerHistory(ctx); err == nil {
		t.Fatal("the cooldown was not reported")
	}
	var days, imported, rows int
	var sell int64
	s.DB.QueryRow(ctx, `SELECT count(*),count(imported_at),COALESCE(sum(row_count),0) FROM dealer_history_imports`).Scan(&days, &imported, &rows)
	s.DB.QueryRow(ctx, `SELECT dealer_sell FROM dealer_history WHERE symbol='2330' AND date='2012-04-30'`).Scan(&sell)
	// Monday to Saturday from 2004-12-17 to 2012-04-30, 2012-04-30 first:
	// the exchange traded on some Saturdays.
	if days < 2300 || imported != 2 || rows != 1 || sell != 663000 || asked[0] != "2012-04-30" || asked[1] != "2012-04-28" {
		t.Fatal(days, imported, rows, sell, asked)
	}
	var waiting bool
	s.DB.QueryRow(ctx, `SELECT next_attempt BETWEEN now()+interval '50 seconds' AND now()+interval '2 minutes' FROM dealer_history_imports WHERE date='2012-04-27'`).Scan(&waiting)
	if !waiting {
		t.Fatal("cooldown")
	}
}
