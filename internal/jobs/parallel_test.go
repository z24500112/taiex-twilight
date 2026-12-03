package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"twstock/internal/provider"
	"twstock/internal/security"
	"twstock/internal/store"
)

func TestItemLeaseFencingAndPause(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	id, _ := s.Queue(ctx, "sync", Params{}, nil)
	_, e := s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1;`, id)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'2330','prices','2026-11-09','2026-11-09')`, id); e != nil {
		t.Fatal(e)
	}
	j := job{ID: id}
	var winners atomic.Int32
	var picked downloadItem
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Go(func() {
			it, e := w.claimItem(ctx, j)
			if e == nil {
				winners.Add(1)
				mu.Lock()
				picked = it
				mu.Unlock()
			} else if e != pgx.ErrNoRows {
				t.Error(e)
			}
		})
	}
	wg.Wait()
	if winners.Load() != 1 {
		t.Fatal("duplicate ownership", winners.Load())
	}
	s.DB.Exec(ctx, `UPDATE job_items SET lease_until=now()-interval '1 second' WHERE job_id=$1`, id)
	replacement, e := w.claimItem(ctx, j)
	if e != nil {
		t.Fatal(e)
	}
	saved := false
	if e = w.completeDownload(ctx, j, picked, "fetched", nil, "old", 0, func() error { saved = true; return nil }); e != nil || saved {
		t.Fatal("stale lease wrote data", e)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='paused' WHERE id=$1`, id)
	if _, e = w.claimItem(ctx, j); e != pgx.ErrNoRows {
		t.Fatal("paused job claimed", e)
	}
	if e = w.completeDownload(ctx, j, replacement, "fetched", nil, "done", 1, func() error { saved = true; return nil }); e != nil || !saved {
		t.Fatal("inflight checkpoint", e)
	}
	var state string
	var done int
	s.DB.QueryRow(ctx, `SELECT state,done FROM jobs WHERE id=$1`, id).Scan(&state, &done)
	if state != "paused" || done != 1 {
		t.Fatal(state, done)
	}
}

func TestExchangeCooldownAndDailyRetry(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	release, e := s.SourceRequest(ctx, "https://www.twse.com.tw/example")
	if e != nil {
		t.Fatal(e)
	}
	release(10 * time.Minute)
	_, e = s.SourceRequest(ctx, "https://openapi.twse.com.tw/example")
	var cooling *store.SourceCooldownError
	if !errors.As(e, &cooling) || cooling.RetryAfter < 9*time.Minute {
		t.Fatal("shared exchange cooldown lost", e)
	}
	root, _ := s.Queue(ctx, "daily", Params{Start: "2026-11-09", End: "2026-11-09"}, nil)
	child, _ := s.Queue(ctx, "official", Params{End: "2026-11-09"}, nil)
	s.DB.Exec(ctx, `UPDATE jobs SET pipeline_id=$1,stage='core' WHERE id IN ($1,$2)`, root, child)
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed_with_errors' WHERE id=$1`, root)
	s.DB.Exec(ctx, `INSERT INTO job_dependencies VALUES($1,$2)`, root, child)
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state) VALUES($1,'2330','prices','2026-11-09','2026-11-09','failed')`, root)
	if e = w.retryDailyDate(ctx, "2026-11-09"); e != nil {
		t.Fatal(e)
	}
	var count int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&count)
	if count != 2 {
		t.Fatal("retry bypassed official dependency")
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, child)
	s.DB.Exec(ctx, `INSERT INTO provider_budget(id,hour) VALUES('finmind',date_trunc('hour',now()))`)
	provider.BlockBudget(ctx, s, 20*time.Minute)
	provider.BlockBudget(ctx, s, time.Minute)
	for i := 0; i < 2; i++ {
		if e = w.retryDailyDate(ctx, "2026-11-09"); e != nil {
			t.Fatal(e)
		}
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&count)
	if count != 3 {
		t.Fatal("duplicate retry job", count)
	}
	var blocked bool
	s.DB.QueryRow(ctx, `SELECT blocked_until>now()+interval '19 minutes' FROM provider_budget WHERE id='finmind'`).Scan(&blocked)
	if !blocked {
		t.Fatal("retry or shorter cooldown reset quota wait")
	}
	var dataset string
	s.DB.QueryRow(ctx, `SELECT dataset FROM job_items WHERE job_id NOT IN ($1,$2)`, root, child).Scan(&dataset)
	if dataset != "TaiwanStockPrice" {
		t.Fatal(dataset)
	}
}

func TestIndependentMinuteAndCalculationLanes(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	minute, _ := s.Queue(ctx, "datasets", Params{Datasets: []string{"TaiwanStockKBar"}}, nil)
	mixed, _ := s.Queue(ctx, "datasets", Params{Datasets: []string{"TaiwanStockKBar", "TaiwanStockPrice"}}, nil)
	analysis, _ := s.Queue(ctx, "recalculate", Params{}, nil)
	for _, tc := range []struct {
		lane string
		id   int64
	}{{"download", mixed}, {"minute", minute}, {"calculation", analysis}} {
		w := &Worker{S: s, Lane: tc.lane}
		j, e := w.claim(ctx)
		if e != nil || j.ID != tc.id {
			t.Fatal("worker claimed another lane", tc, j, e)
		}
	}
}

func TestDailyPipelineBarrierAndFiveDayWindow(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s, Lane: "download"}
	calc := &Worker{S: s, Lane: "calculation"}
	seedRefresh(t, s)
	id, e := s.Queue(ctx, "daily", Params{Start: "2026-10-01", End: "2026-10-25"}, nil)
	if e != nil {
		t.Fatal(e)
	}
	j := job{ID: id, Kind: "daily", Params: Params{Start: "2026-10-01", End: "2026-10-25"}}
	if e = w.dailyWindow(ctx, &j); e != nil {
		t.Fatal(e)
	}
	if j.Params.Start != "2026-10-21" {
		t.Fatal(j.Params)
	}
	if e = w.prepareItems(ctx, j, j.Params.Start, true); e != nil {
		t.Fatal(e)
	}
	var prepared bool
	if e = s.DB.QueryRow(ctx, `SELECT (checkpoint->>'prepared')::boolean FROM jobs WHERE id=$1`, id).Scan(&prepared); e != nil || !prepared {
		t.Fatal("preparation checkpoint must commit with children", e)
	}
	if e = w.dispatchAnalysisRefresh(ctx); e != nil {
		t.Fatal(e)
	}
	stream, e := calc.claim(ctx)
	if e != nil || stream.Params.Purpose != "current-analysis" {
		t.Fatal("expected available current results during download", stream, e)
	}
	// Finish the independent refreshes; the checks below exercise the pipeline's own dependencies.
	if _, e = s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE params->>'purpose' IN ('current-analysis','auto-analysis')`); e != nil {
		t.Fatal(e)
	}
	first, e := w.claim(ctx)
	if e != nil || first.Kind != "official" {
		t.Fatal(first, e)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE pipeline_id=$1 AND kind='official'`, id)
	next, e := w.claim(ctx)
	if e != nil || next.ID != id {
		t.Fatal(next, e)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed_with_errors' WHERE id=$1`, id)
	for i := 0; i < 2; i++ {
		if e = w.advancePipelines(ctx); e != nil {
			t.Fatal(e)
		}
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE pipeline_id=$1 AND stage IN ('analysis','quality')`, id).Scan(&n)
	if n != 2 {
		t.Fatal("duplicate successors", n)
	}
	a, e := calc.claim(ctx)
	if e != nil || a.Kind != "recalculate" {
		t.Fatal(a, e)
	}
	if _, e = calc.claim(ctx); e != pgx.ErrNoRows {
		t.Fatal("quality ran before analysis", e)
	}
	s.DB.Exec(ctx, `INSERT INTO analysis_refresh(symbol,from_date) VALUES('2330','2026-10-24') ON CONFLICT(symbol) DO UPDATE SET from_date=excluded.from_date`)
	if e = w.advancePipelines(ctx); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM analysis_refresh`).Scan(&n)
	if n != 1 {
		t.Fatal("late revision lost", n)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE id=$1`, a.ID)
	q, e := calc.claim(ctx)
	if e != nil || q.Kind != "quality_audit" {
		t.Fatal(q, e)
	}
}

// Actual HTTP + PostgreSQL writes, using synthetic source responses only.
// Keep the production Sponsor budget/pace, so speedups do not bypass quota.
func TestDownloadConcurrencyBenchmark(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	encrypted, _ := vault.Encrypt("test-token")
	if _, e = s.DB.Exec(ctx, `UPDATE providers SET encrypted_token=$1,enabled=true,sponsor_verified=true,paid_enabled=true,requests_per_hour=6000,official_limit=6000`, encrypted); e != nil {
		t.Fatal(e)
	}
	var requests, active, peak atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		time.Sleep(1200 * time.Millisecond)
		rw.Header().Set("Content-Type", "application/json")
		json.NewEncoder(rw).Encode(map[string]any{"status": 200, "msg": "success", "data": []map[string]any{{"date": "2026-11-09", "stock_id": r.URL.Query().Get("data_id"), "per": 12}}})
	}))
	defer srv.Close()
	t.Setenv("FINMIND_BASE_URL", srv.URL+"/api/v4/data")
	for i := 0; i < 8; i++ {
		_, e = s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES($1,'benchmark','twse')`, fmt.Sprint(9000+i))
		if e != nil {
			t.Fatal(e)
		}
	}
	durations := map[int]time.Duration{}
	for _, concurrency := range []int{1, 4} {
		id, _ := s.Queue(ctx, "datasets", Params{}, nil)
		s.DB.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=8 WHERE id=$1`, id)
		for i := 0; i < 8; i++ {
			s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,'TaiwanStockPER','2026-11-09','2026-11-09')`, id, fmt.Sprint(9000+i))
		}
		w := &Worker{S: s, Vault: vault, Concurrency: concurrency, Lane: "download"}
		start := time.Now()
		for k := 0; k < 12; k++ {
			j, e := w.claim(ctx)
			if e == pgx.ErrNoRows {
				break
			}
			if e != nil {
				t.Fatal(e)
			}
			if e = w.step(ctx, j); e != nil {
				t.Fatal(e)
			}
		}
		durations[concurrency] = time.Since(start)
		var done int
		var state string
		s.DB.QueryRow(ctx, `SELECT done,state FROM jobs WHERE id=$1`, id).Scan(&done, &state)
		if done != 8 || state != "completed" {
			t.Fatal(done, state)
		}
	}
	var stored int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM dataset_records WHERE dataset='TaiwanStockPER'`).Scan(&stored)
	if stored != 8 || requests.Load() != 16 || peak.Load() < 2 {
		t.Fatal("write dedupe/request count/concurrency", stored, requests.Load(), peak.Load())
	}
	if durations[4] >= durations[1] {
		t.Fatal("parallel run did not reduce network wait", durations)
	}
	t.Logf("same 8 items, requests=8/run, Sponsor 4800 historical/hour pace: serial=%s parallel4=%s peak_http=%d rows=%d", durations[1], durations[4], peak.Load(), stored)
}
