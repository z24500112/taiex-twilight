package jobs

import (
	"context"
	"testing"
	"time"
)

// The stock page opens on today's minute candles only while TWSE's regular
// session trades: 09:00 to 13:30 on a weekday that is no market holiday, or
// on a weekend the calendar opens.
func TestRegularSessionOpen(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, e := s.DB.Exec(ctx, `INSERT INTO market_holidays(date,description) VALUES('2026-12-25','holiday');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-12-12',true,'fixture')`); e != nil {
		t.Fatal(e)
	}
	taipei, _ := time.LoadLocation("Asia/Taipei")
	for _, c := range []struct {
		at   string
		open bool
	}{
		{"2026-12-08 08:59", false}, {"2026-12-08 09:00", true}, {"2026-12-08 13:29", true}, {"2026-12-08 13:30", false},
		{"2026-12-25 10:00", false}, // a market holiday on a weekday
		{"2026-12-13 10:00", false}, // a Sunday
		{"2026-12-12 10:00", true},  // a Saturday the calendar opens
	} {
		at, _ := time.ParseInLocation("2006-01-02 15:04", c.at, taipei)
		open, e := s.RegularSessionOpen(ctx, at.UTC())
		if e != nil {
			t.Fatal(e)
		}
		if open != c.open {
			t.Errorf("%s: open=%v, want %v", c.at, open, c.open)
		}
	}
}
