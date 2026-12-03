package realtime

import (
	"context"
	"time"
	"twstock/internal/provider"
)

func (c *Collector) SyncCalendar(ctx context.Context) error {
	source := provider.NewOfficialWithStore(c.S)
	source.HTTP.Timeout = 8 * time.Second
	days, e := source.Holidays(ctx)
	if e != nil {
		return e
	}
	tx, e := c.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	for _, day := range days {
		if !day.Open {
			_, e = tx.Exec(ctx, `INSERT INTO market_holidays(date,description) VALUES($1,$2) ON CONFLICT(date) DO UPDATE SET description=excluded.description,fetched_at=now()`, day.Date, day.Description)
		} else {
			_, e = tx.Exec(ctx, `DELETE FROM market_holidays WHERE date=$1`, day.Date)
		}
		if e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1,$2,'twse-schedule') ON CONFLICT(market,date) DO UPDATE SET is_open=excluded.is_open,source=excluded.source`, day.Date, day.Open); e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}
