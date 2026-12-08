package provider

import (
	"context"
	"time"
	"twstock/internal/store"
)

// The source counts a member's requests over the last 60 minutes, not by the
// clock hour (migration 055 records the measurement). The window is the
// current minute and the 60 before it: at most a minute more than the
// source's own, so the count errs on the careful side.
const usageWindow = `id='finmind' AND minute>=date_trunc('minute',$1::timestamptz)-interval '60 minutes'`

// liveHeadroom is what background work leaves under the limit for the live
// collectors. Requests leave the window minute by minute as new ones enter,
// so the live collectors only need room for what they send before the next
// minute frees more: twice their last ten minutes, at least 120 (a quarter
// of an hour of futures polling when a session opens on a full window) and
// at most the 600, or a fifth of a small limit, that the clock hour kept.
func liveHeadroom(limit, recentLive int) int {
	return min(min(600, limit/5), max(120, 2*recentLive))
}

// PostgreSQL is the durable shared budget for api, worker and realtime. Losing
// Redis never resets quota counters. A small reservation protects live polling.
func WaitBudget(ctx context.Context, s *store.Store, live bool) error {
	for {
		tx, e := s.DB.Begin(ctx)
		if e != nil {
			return e
		}
		var limit int
		var verified, enabled bool
		e = tx.QueryRow(ctx, `SELECT CASE WHEN official_limit>0 THEN LEAST(requests_per_hour,official_limit*9/10) ELSE requests_per_hour END,sponsor_verified,enabled FROM providers WHERE id='finmind'`).Scan(&limit, &verified, &enabled)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		if !enabled {
			tx.Rollback(ctx)
			return &Error{Kind: "disabled", Message: "FinMind 已停用"}
		}
		_, e = tx.Exec(ctx, `INSERT INTO provider_budget(id,hour) VALUES('finmind',date_trunc('hour',now())) ON CONFLICT DO NOTHING`)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		var next time.Time
		var blocked *time.Time
		// The row lock orders every caller; the usage rows are read under it.
		e = tx.QueryRow(ctx, `SELECT next_at,blocked_until FROM provider_budget WHERE id='finmind' FOR UPDATE`).Scan(&next, &blocked)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		now := time.Now()
		var used, recentLive int
		e = tx.QueryRow(ctx, `SELECT COALESCE(sum(live+background+external),0),
 COALESCE(sum(live) FILTER (WHERE minute>=date_trunc('minute',$1::timestamptz)-interval '10 minutes'),0)
 FROM provider_usage WHERE `+usageWindow, now).Scan(&used, &recentLive)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		cap := limit
		if verified && !live {
			cap -= liveHeadroom(limit, recentLive)
		}
		if blocked != nil && blocked.After(now) {
			tx.Rollback(ctx)
			return &Error{"source_cooldown", "來源限流冷卻中，等待預計重試時間", time.Until(*blocked)}
		}
		if used >= cap {
			tx.Rollback(ctx)
			// The oldest minute leaves the window when the next one begins.
			wait := time.Until(now.Truncate(time.Minute).Add(time.Minute)) + time.Second
			if !live && used < limit {
				return &Error{"background_budget", "背景下載等待預算，保留即時行情額度", wait}
			}
			return &Error{"total_budget", "本站過去一小時的請求預算已用完，等待額度釋出", wait}
		}
		// Give both the 10-second stock and 30-second futures collectors a
		// complete polling cycle before background traffic resumes.
		if !live && blocked != nil && now.Before(blocked.Add(35*time.Second)) {
			tx.Rollback(ctx)
			return &Error{"background_budget", "額度冷卻已到期，優先恢復即時收集", time.Until(blocked.Add(35 * time.Second))}
		}
		if !live && next.After(now) {
			tx.Rollback(ctx)
			delay := time.Until(next)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
			continue
		}
		// Background requests are spread over the hour, so that the window
		// frees room as evenly as it is used.
		pace := 3600. / float64(max(1, cap))
		column := "background"
		if live {
			pace, column = 0, "live"
		}
		var first bool
		e = tx.QueryRow(ctx, `INSERT INTO provider_usage(id,minute,`+column+`) VALUES('finmind',date_trunc('minute',$1::timestamptz),1)
 ON CONFLICT(id,minute) DO UPDATE SET `+column+`=provider_usage.`+column+`+1 RETURNING xmax=0`, now).Scan(&first)
		if e == nil && first {
			_, e = tx.Exec(ctx, `DELETE FROM provider_usage WHERE id='finmind' AND minute<$1::timestamptz-interval '3 hours'`, now)
		}
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		// provider_budget.used keeps showing the count the admission used.
		_, e = tx.Exec(ctx, `UPDATE provider_budget SET hour=date_trunc('hour',$1::timestamptz),used=$2,next_at=CASE WHEN $3 THEN next_at ELSE now()+($4*interval '1 second') END WHERE id='finmind'`, now, used+1, live, pace)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		return tx.Commit(ctx)
	}
}

// SyncUsage aligns the budget with the count the source reports for the last
// hour. What it reports beyond this site's own requests is kept as external
// use from now on (its age is unknown, so it stays for a whole window); a
// report below this site's own count changes nothing but clears older
// external use, which the report no longer contains.
func SyncUsage(ctx context.Context, s *store.Store, reported int) error {
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `INSERT INTO provider_budget(id,hour) VALUES('finmind',date_trunc('hour',now())) ON CONFLICT DO NOTHING`); e != nil {
		return e
	}
	var locked string
	if e = tx.QueryRow(ctx, `SELECT id FROM provider_budget WHERE id='finmind' FOR UPDATE`).Scan(&locked); e != nil {
		return e
	}
	now := time.Now()
	var own int
	if e = tx.QueryRow(ctx, `SELECT COALESCE(sum(live+background),0) FROM provider_usage WHERE `+usageWindow, now).Scan(&own); e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, `UPDATE provider_usage SET external=0 WHERE id='finmind' AND external<>0`); e != nil {
		return e
	}
	extra := max(0, reported-own)
	if extra > 0 {
		if _, e = tx.Exec(ctx, `INSERT INTO provider_usage(id,minute,external) VALUES('finmind',date_trunc('minute',$1::timestamptz),$2)
 ON CONFLICT(id,minute) DO UPDATE SET external=excluded.external`, now, extra); e != nil {
			return e
		}
	}
	if _, e = tx.Exec(ctx, `UPDATE provider_budget SET hour=date_trunc('hour',$1::timestamptz),used=$2 WHERE id='finmind'`, now, own+extra); e != nil {
		return e
	}
	return tx.Commit(ctx)
}

func BlockBudget(ctx context.Context, s *store.Store, delay time.Duration) {
	if delay <= 0 {
		return
	}
	// Concurrent rejections belong to the same outage. Waiting workers must not
	// move its absolute deadline forward each time they encounter the gate.
	s.DB.Exec(ctx, `UPDATE provider_budget SET blocked_until=$1 WHERE id='finmind' AND (blocked_until IS NULL OR blocked_until<=now())`, time.Now().Add(delay))
}
