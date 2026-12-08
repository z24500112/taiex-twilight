package marketdata

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

func recoveryBar(t *testing.T, s *store.Store, p, contract, date, session, clock, source string) {
	t.Helper()
	ctx := context.Background()
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback(ctx)
	at := stamp(date, clock)
	trade := date
	if session == "night" {
		trade = "2026-11-16"
	}
	b := Bar{Product: p, Contract: contract, Date: trade, Session: session, Start: at, End: at.Add(time.Minute), Open: ptr(100), High: ptr(101), Low: ptr(99), Close: ptr(100), Source: source, Missing: []string{}}
	if e = SaveBar(ctx, tx, b, "1"); e != nil {
		t.Fatal(e)
	}
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
}
func TestRecoveryGapLifecycleAndRestart(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	now := stamp("2026-11-17", "11:04")
	recoveryBar(t, s, "TAIEX", "", "2026-11-17", "day", "09:54", "sampled")
	recoveryBar(t, s, "TAIEX", "", "2026-11-17", "day", "11:04", "sampled")
	for range 2 {
		if e := w.recoverIntraday(ctx, now); e != nil {
			t.Fatal(e)
		}
	}
	var n int
	var state string
	var minutes float64
	if e := s.DB.QueryRow(ctx, `SELECT count(*),min(state),min(extract(epoch FROM(gap_end-gap_start))/60) FROM intraday_recovery`).Scan(&n, &state, &minutes); e != nil || n != 1 || state != "waiting_publication" || minutes != 69 {
		t.Fatal(n, state, minutes, e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&n)
	if n != 0 {
		t.Fatal("fetched before publication")
	}
	for range 2 {
		if e := w.recoverIntraday(ctx, stamp("2026-11-17", "16:00")); e != nil {
			t.Fatal(e)
		}
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&n)
	if n != 1 {
		t.Fatal("duplicate recovery", n)
	}
	recoveryBar(t, s, "TAIEX", "", "2026-11-17", "day", "09:55", "official")
	if e := s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state == "complete" {
		t.Fatal("partial response closed gap")
	}
	for at := stamp("2026-11-17", "09:56"); at.Before(now); at = at.Add(time.Minute) {
		recoveryBar(t, s, "TAIEX", "", "2026-11-17", "day", at.Format("15:04"), "official")
	}
	if e := s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state != "complete" {
		t.Fatal(state)
	}
	public, e := s.Recoveries(ctx, "market", "TAIEX", "", "2026-11-17", "2026-11-17", false)
	if e != nil || len(public) != 1 || public[0]["job_id"] != nil {
		t.Fatal(public, e)
	}
}
func TestRecoveryNightPhysicalDaysAndFeedPersistence(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := stamp("2026-11-16", "10:00")
	recoveryBar(t, s, "TX", "202611", "2026-11-13", "night", "23:58", "sampled")
	recoveryBar(t, s, "TX", "202611", "2026-11-14", "night", "00:02", "sampled")
	if e := s.DiscoverRecoveryGaps(ctx, now); e != nil {
		t.Fatal(e)
	}
	var n int
	var due time.Time
	s.DB.QueryRow(ctx, `SELECT count(*),max(due_at) FROM intraday_recovery`).Scan(&n, &due)
	if n != 2 || !due.Equal(stamp("2026-11-16", "16:40")) {
		t.Fatal(n, due)
	}
	retry := now.Add(time.Hour)
	for range 2 {
		if e := s.FeedAttempt(ctx, "futures", "quota", &retry, false, now); e != nil {
			t.Fatal(e)
		}
	}
	if e := s.FeedAttempt(ctx, "futures", "", nil, true, retry); e != nil {
		t.Fatal(e)
	}
	if e := s.FeedAttempt(ctx, "futures", "", nil, true, retry.Add(time.Second)); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM intraday_outages`).Scan(&n)
	if n != 1 {
		t.Fatal("outage duplicated", n)
	}
}
func TestRecoveryBudgetReservationNeverBlocksLive(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, e := s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6000,official_limit=6000;INSERT INTO provider_usage(id,minute,background) VALUES('finmind',date_trunc('minute',now())-interval '30 minutes',5300)`)
	if e != nil {
		t.Fatal(e)
	}
	var pe *provider.Error
	e = provider.WaitBudget(ctx, s, false)
	if !errors.As(e, &pe) || pe.Kind != "background_budget" {
		t.Fatal(e)
	}
	if e = provider.WaitBudget(ctx, s, true); e != nil {
		t.Fatal("live reservation lost", e)
	}
	provider.BlockBudget(ctx, s, time.Minute)
	var deadline time.Time
	s.DB.QueryRow(ctx, `SELECT blocked_until FROM provider_budget`).Scan(&deadline)
	provider.BlockBudget(ctx, s, time.Hour)
	var after time.Time
	s.DB.QueryRow(ctx, `SELECT blocked_until FROM provider_budget`).Scan(&after)
	if !after.Equal(deadline) {
		t.Fatal("same cooldown extended")
	}
	s.DB.Exec(ctx, `UPDATE provider_usage SET background=5400 WHERE background=5300; UPDATE provider_budget SET blocked_until=now()-interval '1 second'`)
	e = provider.WaitBudget(ctx, s, true)
	if !errors.As(e, &pe) || pe.Kind != "total_budget" {
		t.Fatal(e)
	}
	// The requests leave the count once they are more than an hour old.
	s.DB.Exec(ctx, `UPDATE provider_usage SET minute=minute-interval '35 minutes' WHERE background=5400`)
	if e = provider.WaitBudget(ctx, s, true); e != nil {
		t.Fatal("aged requests still counted", e)
	}
	e = provider.WaitBudget(ctx, s, false)
	if !errors.As(e, &pe) || pe.Kind != "background_budget" || pe.RetryAfter > 35*time.Second {
		t.Fatal("background resumed before live polling cycle", e)
	}
}
func TestRetryAfterHTMLAndJSON(t *testing.T) {
	for _, code := range []int{429, 402} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "42")
			w.WriteHeader(code)
			if code == 429 {
				w.Write([]byte("<html>slow down</html>"))
			} else {
				w.Write([]byte(`{"status":402,"msg":"Requests reach the upper limit."}`))
			}
		}))
		c := provider.New("")
		c.BaseURL = srv.URL
		_, e := c.Fetch(context.Background(), "x", "", "", "")
		srv.Close()
		var pe *provider.Error
		if !errors.As(e, &pe) || pe.Kind != "quota" || pe.RetryAfter != 42*time.Second {
			t.Fatal(e)
		}
	}
}
