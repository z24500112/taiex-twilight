package jobs

import (
	"context"
	"testing"
	"time"
)

// The stock page opens on today's minute candles only while TWSE's regular
// session trades: 09:00 to 13:30 on a weekday that is no market holiday, or
// on a weekend the calendar opens. After it, a day the live feed has quotes of
// is closed, and the page keeps showing it until its official prices are in.
func TestMarketSession(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, e := s.DB.Exec(ctx, `INSERT INTO market_holidays(date,description) VALUES('2026-12-25','holiday');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-12-12',true,'fixture');
 INSERT INTO instruments(symbol,name,market,kind) VALUES('9771','quoted','twse','stock'),('9772','holiday','twse','stock');
 INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) VALUES('9771','2026-12-08','2026-12-08 13:30+08','2026-12-08 13:30+08','{}'),('9772','2026-12-25','2026-12-25 13:30+08','2026-12-25 13:30+08','{}')`); e != nil {
		t.Fatal(e)
	}
	taipei, _ := time.LoadLocation("Asia/Taipei")
	for _, c := range []struct {
		at           string
		open, closed bool
	}{
		{"2026-12-08 08:59", false, false}, {"2026-12-08 09:00", true, false}, {"2026-12-08 13:29", true, false},
		{"2026-12-08 13:30", false, true}, {"2026-12-08 23:59", false, true},
		{"2026-12-09 00:00", false, false},
		{"2026-12-09 14:00", false, false},                                     // a weekday without a quote: the market never opened
		{"2026-12-25 10:00", false, false}, {"2026-12-25 14:00", false, false}, // a market holiday on a weekday
		{"2026-12-13 10:00", false, false}, {"2026-12-13 14:00", false, false}, // a Sunday
		{"2026-12-12 10:00", true, false}, // a Saturday the calendar opens
	} {
		at, _ := time.ParseInLocation("2006-01-02 15:04", c.at, taipei)
		open, closed, e := s.MarketSession(ctx, at.UTC())
		if e != nil {
			t.Fatal(e)
		}
		if open != c.open || closed != c.closed {
			t.Errorf("%s: open=%v closed=%v, want %v %v", c.at, open, closed, c.open, c.closed)
		}
	}
}
