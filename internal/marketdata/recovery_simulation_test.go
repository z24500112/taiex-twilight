package marketdata

import (
	"context"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"twstock/internal/provider"
	"twstock/internal/security"
)

func TestRecoveryPostmanSimulation(t *testing.T) {
	base := os.Getenv("FINMIND_SIMULATION_URL")
	if base == "" {
		t.Skip("local Postman simulation required")
	}
	u, e := url.Parse(base)
	if e != nil || (u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost") {
		t.Fatal("loopback only")
	}
	s := testStore(t)
	ctx := context.Background()
	v, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	enc, _ := v.Encrypt("recovery-test-token")
	_, e = s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6000,official_limit=6000,encrypted_token=$1;`, enc)
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("FINMIND_BASE_URL", strings.TrimSuffix(base, "/")+"/api/v4/data")
	w := Worker{S: s, Vault: v}
	client, e := w.client(ctx, true)
	if e != nil {
		t.Fatal(e)
	}
	_, e = client.Request(ctx, "taiwan_stock_tick_snapshot", url.Values{"data_id": {"001"}})
	var pe *provider.Error
	if !errors.As(e, &pe) || pe.Kind != "quota" || pe.RetryAfter != time.Second {
		t.Fatal("missing source throttle", e)
	}
	provider.BlockBudget(ctx, s, pe.RetryAfter)
	s.FeedAttempt(ctx, "indices", pe.Kind, nil, false, stamp("2026-11-17", "09:54"))
	s.DB.Exec(ctx, `UPDATE provider_budget SET blocked_until=now()-interval '1 second'`)
	rows, e := client.Request(ctx, "taiwan_stock_tick_snapshot", url.Values{"data_id": {"001"}})
	if e != nil || len(rows) != 1 {
		t.Fatal("latest did not resume", e)
	}
	s.FeedAttempt(ctx, "indices", "", nil, true, stamp("2026-11-17", "11:04"))
	// Advance the durable deadline past the live-first grace period, without
	// sleeping or weakening the production admission gate.
	s.DB.Exec(ctx, `UPDATE provider_budget SET blocked_until=now()-interval '36 seconds'`)
	recoveryBar(t, s, "TAIEX", "", "2026-11-17", "day", "09:54", "sampled")
	recoveryBar(t, s, "TAIEX", "", "2026-11-17", "day", "11:04", "sampled")
	s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES('2026-11-17',true,'fixture')`)
	if e = w.recoverIntraday(ctx, stamp("2026-11-17", "16:00")); e != nil {
		t.Fatal(e)
	}
	for i, want := range []string{"pending", "pending", "completed"} {
		task, e := w.claim(ctx)
		if e != nil {
			t.Fatal(e)
		}
		w.process(ctx, task)
		var state string
		var next time.Time
		if e = s.DB.QueryRow(ctx, `SELECT state,next_run FROM job_items WHERE id=$1`, task.ID).Scan(&state, &next); e != nil || state != want {
			t.Fatal(i, state, want, e)
		}
		if i < 2 {
			delay := time.Until(next)
			expected := time.Duration(i+1) * 30 * time.Minute
			if delay < expected-time.Minute || delay > expected+time.Minute {
				t.Fatal("retry interval", delay)
			}
		}
		if e = s.RefreshRecoveries(ctx, time.Now()); e != nil {
			t.Fatal(e)
		}
		s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
		if (state == "complete") != (i == 2) {
			t.Fatal("false completion", i, state)
		}
		s.DB.Exec(ctx, `UPDATE job_items SET next_run=now()-interval '1 second' WHERE id=$1`, task.ID)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM market_bars WHERE source_kind='official'`).Scan(&n)
	if n != 271 {
		t.Fatal(n)
	}
}
