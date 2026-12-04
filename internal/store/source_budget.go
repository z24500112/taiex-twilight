package store

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Serialize exchange requests across download and calculation services, and
// leave two seconds after each response, including failures, before the next.
type SourceCooldownError struct{ RetryAfter time.Duration }

func (e *SourceCooldownError) Error() string {
	return "官方來源要求暫緩請求，等待共用冷卻時間"
}

func SourceRetryAfter(header string) time.Duration {
	delay := time.Minute
	if seconds, err := strconv.Atoi(header); err == nil && seconds > 0 {
		delay = time.Duration(seconds) * time.Second
	} else if until, err := http.ParseTime(header); err == nil && time.Until(until) > 0 {
		delay = time.Until(until)
	}
	return max(time.Minute, delay)
}

func (s *Store) SourceRequest(ctx context.Context, address string) (func(time.Duration), error) {
	u, e := url.Parse(address)
	if e != nil {
		return nil, e
	}
	host := u.Hostname()
	for _, domain := range []string{"twse.com.tw", "tpex.org.tw"} {
		// The exchange's document server limits downloads on its own, so it
		// keeps a budget of its own.
		if host != "doc.twse.com.tw" && (host == domain || strings.HasSuffix(host, "."+domain)) {
			host = domain
		}
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return nil, e
	}
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,7712319))`, host); e != nil {
		tx.Rollback(ctx)
		return nil, e
	}
	if _, e = tx.Exec(ctx, `INSERT INTO source_request_budget(source) VALUES($1) ON CONFLICT DO NOTHING`, host); e != nil {
		tx.Rollback(ctx)
		return nil, e
	}
	var next time.Time
	if e = tx.QueryRow(ctx, `SELECT next_at FROM source_request_budget WHERE source=$1`, host).Scan(&next); e != nil {
		tx.Rollback(ctx)
		return nil, e
	}
	if delay := time.Until(next); delay > 0 {
		if delay > 3*time.Second {
			tx.Rollback(ctx)
			return nil, &SourceCooldownError{RetryAfter: delay}
		}
		select {
		case <-ctx.Done():
			tx.Rollback(context.Background())
			return nil, ctx.Err()
		case <-time.After(delay):
		}
	}
	return func(cooldown time.Duration) {
		release, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		defer tx.Rollback(release)
		if _, err := tx.Exec(release, `UPDATE source_request_budget SET next_at=GREATEST(next_at,clock_timestamp()+$2*interval '1 second') WHERE source=$1`, host, max(2*time.Second, cooldown).Seconds()); err == nil {
			tx.Commit(release)
		}
	}, nil
}
