package jobs

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
	"twstock/internal/provider"
	"twstock/internal/security"
	"twstock/internal/store"
)

func TestStockRecoveryScopePartialRetryAndNoTrades(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now, _ := time.Parse(time.RFC3339, "2026-11-17T17:00:00+08:00")
	_, e := s.DB.Exec(ctx, `CREATE TABLE recovery_samples PARTITION OF sampled_minutes DEFAULT;
 INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','tracked','twse','stock'),('3324','not tracked','tpex','stock');
 INSERT INTO intraday_interest(symbol,date) VALUES('2330','2026-11-17');
 INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,first_at,last_at)
 SELECT '2026-11-17',symbol,t,'regular',100,101,99,100,1000,t,t FROM instruments CROSS JOIN unnest(ARRAY['2026-11-17 09:54+08'::timestamptz,'2026-11-17 11:04+08'::timestamptz])t;`)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.DiscoverRecoveryGaps(ctx, now); e != nil {
		t.Fatal(e)
	}
	var n int
	var symbol string
	s.DB.QueryRow(ctx, `SELECT count(*),min(symbol) FROM intraday_recovery`).Scan(&n, &symbol)
	if n != 1 || symbol != "2330" {
		t.Fatal("expanded download scope", n, symbol)
	}
	id, _ := s.Queue(ctx, "datasets", Params{Start: "2026-11-17", End: "2026-11-17", Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockKBar"}}, nil)
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'2330','TaiwanStockKBar','2026-11-17','2026-11-17')`, id)
	w := Worker{S: s}
	j := job{ID: id}
	it, e := w.claimItem(ctx, j)
	if e != nil {
		t.Fatal(e)
	}
	if e = w.completeDownload(ctx, j, it, "fetched", nil, "", 0, nil); e != nil {
		t.Fatal(e)
	}
	var state string
	var due time.Time
	s.DB.QueryRow(ctx, `SELECT state,next_run FROM job_items WHERE id=$1`, it.ID).Scan(&state, &due)
	if state != "pending" || time.Until(due) < 29*time.Minute {
		t.Fatal("partial response lost retry", state, due)
	}
	// Same-scope cumulative snapshot confirms the sparse minute response. Daily
	// volume also contains odd-lot/block trades and is not a valid comparator.
	s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('2330','2026-11-17',2000,'twse','official',1);
 UPDATE sampled_minutes SET last_total=2000 WHERE symbol='2330' AND minute='2026-11-17 11:04+08';
 INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES('2330','2026-11-17',2,1);
 INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) SELECT symbol,date,minute,session,open,high,low,close,volume,1 FROM sampled_minutes WHERE symbol='2330'`)
	if e = s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state != "no_trades" {
		t.Fatal("true no-trade evidence lost", state)
	}
}

func TestStockSparseRecoveryVolumeScopeLatencyAndRevision(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now, _ := time.Parse(time.RFC3339, "2026-11-17T17:00:00+08:00")
	_, e := s.DB.Exec(ctx, `CREATE TABLE recovery_samples PARTITION OF sampled_minutes DEFAULT;
 INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','fixture','twse','stock');
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('2330','2026-11-17',2123,'twse','fixture',1);
 INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES('2330','2026-11-17',2,1);
 INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
 VALUES('2330','2026-11-17','2026-11-17 09:54+08','regular',100,100,100,100,1000,1),
 ('2330','2026-11-17','2026-11-17 11:03+08','regular',100,100,100,100,1000,1);
 INSERT INTO sampled_minutes(date,symbol,minute,session,open,high,low,close,volume,last_total,first_at,last_at)
 VALUES('2026-11-17','2330','2026-11-17 11:05+08','regular',100,100,100,100,1000,2000,'2026-11-17 11:05+08','2026-11-17 11:05:50+08');
 INSERT INTO intraday_recovery(kind,symbol,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 VALUES('stock','2330','regular','2026-11-17','2026-11-17','TaiwanStockKBar','2026-11-17 09:55+08','2026-11-17 11:04+08','2026-11-17 16:00+08');`)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	var state string
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state != "no_trades" {
		t.Fatal("odd lots or delayed quote rejected independent prefix evidence", state)
	}
	// A later source withdrawal must revoke a previously resolved gap.
	s.DB.Exec(ctx, `UPDATE official_minutes SET volume=999 WHERE minute='2026-11-17 11:03+08'`)
	if e = s.RefreshRecoveries(ctx, now.Add(time.Hour)); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state != "source_missing" {
		t.Fatal("revised incomplete evidence left gap closed", state)
	}
	// A matching prefix BEFORE the gap cannot certify its missing suffix.
	s.DB.Exec(ctx, `UPDATE sampled_minutes SET last_total=1000`)
	if e = s.RefreshRecoveries(ctx, now); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM intraday_recovery`).Scan(&state)
	if state == "no_trades" {
		t.Fatal("pre-gap total incorrectly certified the outage")
	}
	// A historical regular-session tape can certify a long quiet interval
	// even when none of the reliable cumulative observations reach its end.
	row := func(clock string) map[string]any {
		return map[string]any{"date": "2026-11-17", "stock_id": "2330", "Time": clock, "volume": "1"}
	}
	ticks, err := listedRegularTicks([]map[string]any{row("09:54:01.32"), row("11:03:00"), row("14:30:00")}, "2330", "2026-11-17")
	if err != nil {
		t.Fatal(err)
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = store.SaveMinuteTicks(ctx, tx, "2330", "2026-11-17", ticks); err != nil {
		tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	read := func(want bool) {
		var match bool
		err := s.DB.QueryRow(ctx, `SELECT stock_gap_volume_verified('2330','2026-11-17','regular','2026-11-17 11:04+08')`).Scan(&match)
		if err != nil || match != want {
			t.Fatal(match, err)
		}
	}
	read(false) // The saved bar had been revised to 999 shares.
	if _, err = s.DB.Exec(ctx, `UPDATE official_minutes SET volume=1000 WHERE minute='2026-11-17 11:03+08'`); err != nil {
		t.Fatal(err)
	}
	read(true)
	_, err = s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,state,total,done,params) VALUES(181,'datasets','waiting',1,0,'{"purpose":"intraday-recovery"}');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind) VALUES(181,'2330','TaiwanStockKBar','2026-11-17','2026-11-17','pending','source_missing');
 UPDATE intraday_recovery SET job_id=181`)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.RefreshRecoveries(ctx, now); err != nil {
		t.Fatal(err)
	}
	var done int
	if err = s.DB.QueryRow(ctx, `SELECT done FROM jobs WHERE id=181`).Scan(&done); err != nil || done != 1 {
		t.Fatal("resolved item was not counted", done, err)
	}
}

func TestRecoveryThirdAttemptRemainsDurableAcrossDaysAndPause(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	now := store.TaipeiNow()
	p := Params{Purpose: "intraday-recovery", Start: "2026-11-17", End: "2026-11-17", Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockKBar"}}
	id, e := s.Queue(ctx, "datasets", p, nil)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.DB.Exec(ctx, `UPDATE jobs SET state='running',checkpoint='{"prepared":true}' WHERE id=$1`, id)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,attempts) VALUES($1,'2330','TaiwanStockKBar','2026-11-17','2026-11-17',2)`, id)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.DB.Exec(ctx, `INSERT INTO intraday_recovery(kind,symbol,session,trading_date,query_date,dataset,gap_start,gap_end,due_at,job_id)
 VALUES('stock','2330','regular','2026-11-17','2026-11-17','TaiwanStockKBar','2026-11-17 09:55+08','2026-11-17 11:04+08','2026-11-17 16:00+08',$1)`, id)
	if e != nil {
		t.Fatal(e)
	}
	j := job{ID: id}
	it, e := w.claimItem(ctx, j)
	if e != nil {
		t.Fatal(e)
	}
	if e = w.completeDownload(ctx, j, it, "fetched", nil, "", 0, nil); e != nil {
		t.Fatal(e)
	}
	if e = w.settleItems(ctx, j); e != nil {
		t.Fatal(e)
	}
	var state, kind string
	var next time.Time
	var attempts int
	if e = s.DB.QueryRow(ctx, `SELECT state,retry_kind,next_run,attempts FROM job_items WHERE id=$1`, it.ID).Scan(&state, &kind, &next, &attempts); e != nil {
		t.Fatal(e)
	}
	if state != "pending" || kind != "source_missing" || attempts != 3 || time.Until(next) < 23*time.Hour {
		t.Fatal(state, kind, next, attempts)
	}
	target := store.RecoveryTarget{Kind: "stock", Symbol: "2330", Dataset: "TaiwanStockKBar", Date: p.End}
	for day := 1; day <= 8; day++ {
		found, e := s.RecoveryJob(ctx, target, now.AddDate(0, 0, day))
		if e != nil || found != id {
			t.Fatal("cross-day job duplicated", found, e)
		}
		if store.RecoveryKey(target, now) != store.RecoveryKey(target, now.AddDate(0, 0, day)) {
			t.Fatal("daily dedup key changed")
		}
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='paused' WHERE id=$1`, id)
	if _, e = s.RecoveryJob(ctx, target, now.AddDate(0, 0, 9)); e != nil {
		t.Fatal(e)
	}
	s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state)
	if state != "paused" {
		t.Fatal("scheduler resumed user pause", state)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_attempt_history WHERE job_id=$1`, id).Scan(&n)
	if n != 1 {
		t.Fatal("attempt history lost", n)
	}
}

func TestRecoveryReusesUnpreparedStockJob(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := store.TaipeiNow()
	day := now.Format("2006-01-02")
	p := Params{Start: day, End: day, Symbols: []string{"2330"}, Datasets: []string{"TaiwanStockKBar"}}
	id, e := s.Queue(ctx, "datasets", p, nil)
	if e != nil {
		t.Fatal(e)
	}
	found, e := s.RecoveryJob(ctx, store.RecoveryTarget{Kind: "stock", Symbol: "2330", Dataset: "TaiwanStockKBar", Date: day}, now)
	if e != nil || found != id {
		t.Fatal("queued work was duplicated", found, id, e)
	}
}
func TestBackgroundWorkerPreservesRealtimeReserve(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if e != nil {
		t.Fatal(e)
	}
	enc, _ := vault.Encrypt("test")
	s.DB.Exec(ctx, `UPDATE providers SET enabled=true,sponsor_verified=true,requests_per_hour=6000,official_limit=6000,encrypted_token=$1`, enc)
	s.DB.Exec(ctx, `INSERT INTO provider_usage(id,minute,background) VALUES('finmind',date_trunc('minute',now())-interval '30 minutes',5300)`)
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits++ }))
	defer srv.Close()
	t.Setenv("FINMIND_BASE_URL", srv.URL+"/data")
	id, _ := s.Queue(ctx, "datasets", Params{}, nil)
	s.DB.Exec(ctx, `UPDATE jobs SET state='running' WHERE id=$1`, id)
	s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'2330','TaiwanStockPER','2026-11-17','2026-11-17')`, id)
	w := Worker{S: s, Vault: vault}
	j := job{ID: id}
	it, e := w.claimItem(ctx, j)
	if e != nil {
		t.Fatal(e)
	}
	e = w.downloadItem(ctx, j, it)
	var pe *provider.Error
	if !errors.As(e, &pe) || pe.Kind != "background_budget" || hits != 0 {
		t.Fatal("gate did not stop upstream", e, hits)
	}
	if e = provider.WaitBudget(ctx, s, true); e != nil {
		t.Fatal("worker stopped live", e)
	}
	var attempts int
	s.DB.QueryRow(ctx, `SELECT attempts FROM job_items WHERE id=$1`, it.ID).Scan(&attempts)
	if attempts != 0 {
		t.Fatal("quota counted as data failure", attempts)
	}
}
