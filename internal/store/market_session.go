package store

import (
	"context"
	"time"
)

// MarketSession tells where TWSE's regular session, 09:00 to 13:30 Taipei
// time, stands at now: open while it is under way, and closed once a day that
// has live quotes is over. Neither before 09:00 or on a day without trading:
// a weekday that is a listed market holiday, or a weekend the calendar does
// not open, as the realtime collector judges the day.
func (s *Store) MarketSession(ctx context.Context, now time.Time) (open, closed bool, err error) {
	loc, err := time.LoadLocation("Asia/Taipei")
	if err != nil {
		return false, false, err
	}
	now = now.In(loc)
	minutes := now.Hour()*60 + now.Minute()
	if minutes < 9*60 {
		return false, false, nil
	}
	var holiday, opened, quoted bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1),EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND is_open),
 EXISTS(SELECT 1 FROM realtime_quotes WHERE trading_date=$1)`, now.Format("2006-01-02")).Scan(&holiday, &opened, &quoted); err != nil {
		return false, false, err
	}
	weekend := now.Weekday() == time.Saturday || now.Weekday() == time.Sunday
	if holiday || weekend && !opened {
		return false, false, nil
	}
	over := minutes >= 13*60+30
	return !over, over && quoted, nil
}
