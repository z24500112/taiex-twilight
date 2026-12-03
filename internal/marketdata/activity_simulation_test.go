package marketdata

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"twstock/internal/security"
)

func TestActivityPostmanSimulation(t *testing.T) {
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
	enc, _ := v.Encrypt("activity-test-token")
	if _, e = s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6000,official_limit=6000,encrypted_token=$1`, enc); e != nil {
		t.Fatal(e)
	}
	t.Setenv("FINMIND_BASE_URL", strings.TrimSuffix(base, "/")+"/api/v4/data")
	w := Worker{S: s, Vault: v}
	s.DB.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES('2026-11-11',true,'fixture')`)
	task := Task{Product: "TAIEX", Dataset: activityDataset, Start: "2026-11-11", End: "2026-11-11"}
	job, e := w.Queue(ctx, "activity-test", task.Start, []Task{task}, nil)
	if e != nil {
		t.Fatal(e)
	}
	for i, want := range []string{"pending", "pending", "pending", "completed"} {
		task, e = w.claim(ctx)
		if e != nil {
			t.Fatal(e)
		}
		w.process(ctx, task)
		var state string
		var next time.Time
		if e = s.DB.QueryRow(ctx, `SELECT state,next_run FROM job_items WHERE id=$1`, task.ID).Scan(&state, &next); e != nil || state != want {
			t.Fatal(i, state, want, e)
		}
		if i < 3 && !next.After(time.Now()) {
			t.Fatal("retry not deferred")
		}
		var n int
		s.DB.QueryRow(ctx, `SELECT count(*) FROM market_activity WHERE (payload->>'market_volume') IS NOT NULL`).Scan(&n)
		if i < 2 && n != 0 || i == 2 && n != 270 || i == 3 && n != 271 {
			t.Fatal("incorrect completeness", i, n)
		}
		s.DB.Exec(ctx, `UPDATE job_items SET next_run=now()-interval '1 second' WHERE id=$1`, task.ID)
		s.DB.Exec(ctx, `UPDATE provider_budget SET blocked_until=now()-interval '36 seconds'`)
	}
	// A corrected/replayed source response overwrites by key, never adds twice.
	var before, after float64
	s.DB.QueryRow(ctx, `SELECT sum((payload->>'market_volume')::numeric) FROM market_activity`).Scan(&before)
	w.Queue(ctx, "activity-replay", task.Start, []Task{task}, nil)
	task, e = w.claim(ctx)
	if e != nil {
		t.Fatal(e)
	}
	w.process(ctx, task)
	s.DB.QueryRow(ctx, `SELECT sum((payload->>'market_volume')::numeric) FROM market_activity`).Scan(&after)
	if before != 6480000 || after != before {
		t.Fatal(before, after)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, job).Scan(&n)
	if n != 1 {
		t.Fatal("retry created duplicates")
	}
}
