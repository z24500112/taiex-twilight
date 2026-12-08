package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"twstock/internal/provider"
	"twstock/internal/security"
)

// FinMind counts the requests of the last 60 minutes. The budget does the
// same: a request made 59 minutes ago still counts, one made 62 minutes ago
// does not, and nothing resets at the top of the hour.
func TestBudgetCountsTheLastSixtyMinutes(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, e := s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6200,official_limit=6000`); e != nil {
		t.Fatal(e)
	}
	used := func() (total, shown int) {
		t.Helper()
		if e := s.DB.QueryRow(ctx, `SELECT (SELECT COALESCE(sum(live+background+external),0) FROM provider_usage WHERE minute>=date_trunc('minute',now())-interval '60 minutes'),
 (SELECT used FROM provider_budget WHERE id='finmind')`).Scan(&total, &shown); e != nil {
			t.Fatal(e)
		}
		return
	}
	var pe *provider.Error
	if e := provider.WaitBudget(ctx, s, false); e != nil {
		t.Fatal(e)
	}
	if total, shown := used(); total != 1 || shown != 1 {
		t.Fatal("one background request", total, shown)
	}
	// 5,400 is nine tenths of the source's 6,000; 120 stay free for live
	// polling while the live collectors are quiet. 5,279 older requests and
	// the one above fill the background's 5,280.
	if _, e := s.DB.Exec(ctx, `INSERT INTO provider_usage(id,minute,background) VALUES('finmind',date_trunc('minute',now())-interval '59 minutes',5279)`); e != nil {
		t.Fatal(e)
	}
	e := provider.WaitBudget(ctx, s, false)
	if !errors.As(e, &pe) || pe.Kind != "background_budget" || pe.RetryAfter <= 0 || pe.RetryAfter > 62*time.Second {
		t.Fatal("background over its share, or a wait longer than a minute", e, pe)
	}
	if e = provider.WaitBudget(ctx, s, true); e != nil {
		t.Fatal("live request refused under the limit", e)
	}
	// The old requests leave the window: no clock hour has to end first.
	s.DB.Exec(ctx, `UPDATE provider_usage SET minute=minute-interval '3 minutes' WHERE background=5279`)
	if e = provider.WaitBudget(ctx, s, false); e != nil {
		t.Fatal("requests older than an hour still counted", e)
	}
	if total, shown := used(); total != 3 || shown != 3 {
		t.Fatal("window after ageing", total, shown)
	}

	// Busy live collectors keep more room: twice their last ten minutes.
	s.DB.Exec(ctx, `DELETE FROM provider_usage`)
	s.DB.Exec(ctx, `INSERT INTO provider_usage(id,minute,live,background) VALUES
 ('finmind',date_trunc('minute',now())-interval '5 minutes',200,0),('finmind',date_trunc('minute',now())-interval '40 minutes',0,4900)`)
	e = provider.WaitBudget(ctx, s, false)
	if !errors.As(e, &pe) || pe.Kind != "background_budget" {
		t.Fatal("background took the room of active live polling", e)
	}
	// The same requests, but the live burst ended twenty minutes ago.
	s.DB.Exec(ctx, `UPDATE provider_usage SET minute=minute-interval '15 minutes' WHERE live=200`)
	if e = provider.WaitBudget(ctx, s, false); e != nil {
		t.Fatal("room kept for live polling that has stopped", e)
	}
	// At the limit itself the live collectors wait too, for a minute at most.
	s.DB.Exec(ctx, `UPDATE provider_usage SET background=5400 WHERE background=4900`)
	e = provider.WaitBudget(ctx, s, true)
	if !errors.As(e, &pe) || pe.Kind != "total_budget" || pe.RetryAfter > 62*time.Second {
		t.Fatal("limit", e)
	}
}

// Two background requests in a row are spaced, so that the window frees room
// as evenly as it is filled.
func TestBudgetPacesBackgroundRequests(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6200,official_limit=6000`)
	start := time.Now()
	for range 3 {
		if e := provider.WaitBudget(ctx, s, false); e != nil {
			t.Fatal(e)
		}
	}
	// 3600 s / 5,280 = 0.68 s between background requests.
	if spent := time.Since(start); spent < 1300*time.Millisecond || spent > 4*time.Second {
		t.Fatal("pace", spent)
	}
	start = time.Now()
	for range 5 {
		if e := provider.WaitBudget(ctx, s, true); e != nil {
			t.Fatal(e)
		}
	}
	if spent := time.Since(start); spent > time.Second {
		t.Fatal("live requests were paced", spent)
	}
}

// The source's own count includes requests this site did not make. A report
// above the site's count is kept as external use; a later report without
// them clears it, and the site's own requests are never discounted.
func TestBudgetFollowsTheSourcesOwnCount(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	encrypted, _ := vault.Encrypt("test-token")
	if _, e = s.DB.Exec(ctx, `UPDATE providers SET encrypted_token=$1,enabled=true,sponsor_verified=true,paid_enabled=true,requests_per_hour=6200,official_limit=6000`, encrypted); e != nil {
		t.Fatal(e)
	}
	s.DB.Exec(ctx, `INSERT INTO provider_usage(id,minute,live,background) VALUES('finmind',date_trunc('minute',now())-interval '20 minutes',100,900)`)
	reported := 3000
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "application/json")
		json.NewEncoder(rw).Encode(map[string]any{"user_count": reported, "api_request_limit": 6000})
	}))
	defer srv.Close()
	t.Setenv("FINMIND_USAGE_URL", srv.URL)
	w := Worker{S: s, Vault: vault}
	read := func() (own, external int) {
		t.Helper()
		if e := s.DB.QueryRow(ctx, `SELECT COALESCE(sum(live+background),0),COALESCE(sum(external),0) FROM provider_usage`).Scan(&own, &external); e != nil {
			t.Fatal(e)
		}
		return
	}
	if e = w.syncUsage(ctx); e != nil {
		t.Fatal(e)
	}
	// The usage query itself is one live request of this site.
	if own, external := read(); own != 1001 || external != 3000-1001 {
		t.Fatal("external use", own, external)
	}
	reported = 400
	if e = w.syncUsage(ctx); e != nil {
		t.Fatal(e)
	}
	if own, external := read(); own != 1002 || external != 0 {
		t.Fatal("a lower report discounted this site's own requests or kept old external use", own, external)
	}
	var shown int
	s.DB.QueryRow(ctx, `SELECT used FROM provider_budget WHERE id='finmind'`).Scan(&shown)
	if shown != 1002 {
		t.Fatal("shown count", shown)
	}
}
