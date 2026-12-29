package httpapi

import (
	"context"
	"fmt"
	"testing"

	"twstock/internal/research"
)

// A member deletes their own backtests: everything of one goes, another's and
// one still running stay, and the last of a comparison takes it along.
func TestDeleteBacktest(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	var version, me, other int64
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO users(username,password_hash,role,status,email) VALUES('another','x','member','active','another@example.test') RETURNING id`).Scan(&other); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'刪除驗收',$1 FROM users RETURNING id,user_id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id,(SELECT user_id FROM s)`, research.DefaultDefinition()).Scan(&version, &me); err != nil {
		t.Fatal(err)
	}
	add := func(owner int64, state string) (run, job int64) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version) VALUES($1,$2,'2026-09-01','2026-10-30',$3) RETURNING id`, owner, version, research.EngineVersion).Scan(&run); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state,report) VALUES('backtest',jsonb_build_object('run_id',$1::bigint,'start','2026-09-01'),$2,'測試',$3,'{"positions":{}}') RETURNING id`, run, owner, state).Scan(&job); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, job, run)
		f.sql(t, `INSERT INTO backtest_inputs(run_id,symbol,payload) VALUES($1,'2330','{}')`, run)
		f.sql(t, `INSERT INTO backtest_bars(run_id,symbol,kind,date,key,payload) VALUES($1,'2330','daily','2026-09-01','2026-09-01','{}')`, run)
		f.sql(t, `INSERT INTO backtest_steps(run_id,step_key,equity,trades,diagnostics) VALUES($1,'2026-09-01','{}','[]','[]')`, run)
		f.sql(t, `INSERT INTO backtest_comments(backtest_id,user_id,body) VALUES($1,$2,'留言')`, run, owner)
		f.sql(t, `INSERT INTO backtest_screen_stocks(run_id,symbol) VALUES($1,'2330')`, run)
		return run, job
	}
	left := func(run int64) (rows int) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM backtests WHERE id=$1)+(SELECT count(*) FROM backtest_inputs WHERE run_id=$1)+(SELECT count(*) FROM backtest_bars WHERE run_id=$1)
			+(SELECT count(*) FROM backtest_steps WHERE run_id=$1)+(SELECT count(*) FROM backtest_comments WHERE backtest_id=$1)+(SELECT count(*) FROM backtest_screen_stocks WHERE run_id=$1)`, run).Scan(&rows); err != nil {
			t.Fatal(err)
		}
		return rows
	}
	remove := func(run int64, want int) {
		t.Helper()
		if code, body := otpHTTP(t, f.client, f.srv.URL, "DELETE", fmt.Sprintf("/backtests/%d", run), nil); code != want {
			t.Fatal(run, code, body)
		}
	}
	job := func(id int64) (state, message string, linked bool) {
		f.app.S.DB.QueryRow(ctx, `SELECT state,message,params ? 'run_id' OR report<>'{}' FROM jobs WHERE id=$1`, id).Scan(&state, &message, &linked)
		return
	}

	kept, _ := add(me, "completed")
	done, doneJob := add(me, "completed")
	remove(done, 200)
	remove(done, 404)
	if state, message, linked := job(doneJob); left(done) != 0 || left(kept) != 6 || state != "completed" || message != "回測結果已刪除" || linked {
		t.Fatal(left(done), left(kept), state, message, linked)
	}
	stuck, stuckJob := add(me, "needs_input")
	remove(stuck, 200)
	if state, _, _ := job(stuckJob); left(stuck) != 0 || state != "cancelled" {
		t.Fatal("a backtest waiting for its member", left(stuck), state)
	}
	for _, state := range []string{"queued", "running", "waiting"} {
		run, _ := add(me, state)
		remove(run, 409)
		if left(run) != 6 {
			t.Fatal(state, left(run))
		}
	}
	theirs, _ := add(other, "completed")
	remove(theirs, 404)
	if left(theirs) != 6 {
		t.Fatal("another member's backtest was deleted")
	}

	// A comparison of two: not before it is over, and gone with the last one.
	first, _ := add(me, "completed")
	second, _ := add(me, "completed")
	var batch int64
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtest_batches(user_id,strategy_id,start_date,end_date,fill_missing) SELECT $1,strategy_id,'2026-09-01','2026-10-30',false FROM strategy_versions WHERE id=$2 RETURNING id`, me, version).Scan(&batch); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `INSERT INTO backtest_batch_items(batch_id,place,name,version_id,run_id) VALUES($1,1,'甲',$2,$3),($1,2,'乙',$2,$4)`, batch, version, first, second)
	remove(first, 409)
	f.sql(t, `UPDATE backtest_batches SET completed_at=now() WHERE id=$1`, batch)
	batches := func() (n int) {
		f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM backtest_batches WHERE id=$1`, batch).Scan(&n)
		return n
	}
	remove(first, 200)
	if batches() != 1 || left(second) != 6 {
		t.Fatal("the comparison went with its first backtest")
	}
	remove(second, 200)
	if batches() != 0 || left(second) != 0 {
		t.Fatal("the empty comparison stayed")
	}
}
