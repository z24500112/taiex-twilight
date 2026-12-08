package store

import (
	"context"
	"time"
)

// RegularSessionOpen reports whether TWSE's regular session, 09:00 to 13:30
// Taipei time, is under way at now: a weekday that is not a listed market
// holiday, or a weekend the calendar opens, as the realtime collector judges
// the day.
func (s *Store) RegularSessionOpen(ctx context.Context, now time.Time) (bool, error) {
	loc, err := time.LoadLocation("Asia/Taipei")
	if err != nil {
		return false, err
	}
	now = now.In(loc)
	minutes := now.Hour()*60 + now.Minute()
	if minutes < 9*60 || minutes >= 13*60+30 {
		return false, nil
	}
	var holiday, open bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1),EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND is_open)`,
		now.Format("2006-01-02")).Scan(&holiday, &open); err != nil {
		return false, err
	}
	weekend := now.Weekday() == time.Saturday || now.Weekday() == time.Sunday
	return !holiday && (open || !weekend), nil
}
