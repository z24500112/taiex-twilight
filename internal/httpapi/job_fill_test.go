package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"twstock/internal/research"
)

// A backtest waiting on the data fills it queued says how far they are, in
// its list, its result, the job list and the job: three fills, one queued
// and one failed, are two finished of three.
func TestBacktestFillProgress(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	definition, _ := json.Marshal(research.DefaultDefinition())
	var version, run, job int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) VALUES($1,'補資料驗收',$2) RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id`, f.uid, definition).Scan(&version); err != nil {
		t.Fatal(err)
	}
	var fills [3]int64
	for i, state := range []string{"completed", "queued", "failed"} {
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,state,params) VALUES('datasets',$1,'{"purpose":"backtest"}') RETURNING id`, state).Scan(&fills[i]); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version) VALUES($1,$2,'2026-01-05','2026-06-30',$3) RETURNING id`,
		f.uid, version, research.EngineVersion).Scan(&run); err != nil {
		t.Fatal(err)
	}
	// Waiting until tomorrow: the test runs no backtest worker, but the state is a waiting backtest's.
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,state,params,created_by,message,next_run) VALUES('backtest','waiting',
		jsonb_build_object('run_id',$1::bigint,'fill_missing',true,'dependencies',$2::bigint[]),$3,'等待 1 個資料補抓工作；缺漏明細見回測報告',now()+interval '1 day') RETURNING id`,
		run, fills[:], f.uid).Scan(&job); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, job, run)
	want := `map[done:2 failed:1 total:3]`
	get := func(path string) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(path, code, out)
		}
		return out
	}
	find := func(items []any, id int64) map[string]any {
		for _, item := range items {
			if row := item.(map[string]any); int64(row["id"].(float64)) == id {
				return row
			}
		}
		t.Fatal("not listed", id)
		return nil
	}
	if got := fmt.Sprint(find(get("/backtests?page=1")["items"].([]any), run)["fill"]); got != want {
		t.Fatal("backtest list", got)
	}
	if got := fmt.Sprint(get(fmt.Sprintf("/backtests/%d", run))["fill"]); got != want {
		t.Fatal("backtest", got)
	}
	if got := fmt.Sprint(find(get("/jobs?scope=user")["items"].([]any), job)["fill"]); got != want {
		t.Fatal("job list", got)
	}
	if got := fmt.Sprint(get(fmt.Sprintf("/jobs/%d", job))["fill"]); got != want {
		t.Fatal("job", got)
	}
	// A job without fills has none.
	if fill := get(fmt.Sprintf("/jobs/%d", fills[0]))["fill"]; fill != nil {
		t.Fatal("a fill's own fills", fill)
	}
}
