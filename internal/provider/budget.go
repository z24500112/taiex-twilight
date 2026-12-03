package provider

import (
	"context"
	"time"
	"twstock/internal/store"
)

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
		var hour, next time.Time
		var used int
		var blocked *time.Time
		e = tx.QueryRow(ctx, `SELECT hour,used,next_at,blocked_until FROM provider_budget WHERE id='finmind' FOR UPDATE`).Scan(&hour, &used, &next, &blocked)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		now := time.Now()
		current := now.UTC().Truncate(time.Hour)
		if !hour.Equal(current) {
			used = 0
			hour = current
		}
		cap := limit
		if verified && !live {
			cap -= min(600, limit/5)
		}
		if blocked != nil && blocked.After(now) {
			tx.Rollback(ctx)
			return &Error{"source_cooldown", "來源限流冷卻中，等待預計重試時間", time.Until(*blocked)}
		}
		if used >= cap {
			tx.Rollback(ctx)
			if !live && used < limit {
				return &Error{"background_budget", "背景下載等待預算，保留即時行情額度", time.Until(current.Add(time.Hour))}
			}
			return &Error{"total_budget", "本站本小時請求預算已用完，等待下一時段", time.Until(current.Add(time.Hour))}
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
		pace := 3600. / float64(max(1, cap))
		if live {
			pace = 0
		}
		_, e = tx.Exec(ctx, `UPDATE provider_budget SET hour=$1,used=$2,next_at=CASE WHEN $3 THEN next_at ELSE now()+($4*interval '1 second') END WHERE id='finmind'`, hour, used+1, live, pace)
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		return tx.Commit(ctx)
	}
}
func BlockBudget(ctx context.Context, s *store.Store, delay time.Duration) {
	if delay <= 0 {
		return
	}
	// Concurrent rejections belong to the same outage. Waiting workers must not
	// move its absolute deadline forward each time they encounter the gate.
	s.DB.Exec(ctx, `UPDATE provider_budget SET blocked_until=$1 WHERE id='finmind' AND (blocked_until IS NULL OR blocked_until<=now())`, time.Now().Add(delay))
}
