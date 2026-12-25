package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"twstock/internal/research"
)

// A comparison of combinations is one report: one row of the member's list
// and of 他人分享, read, shared and commented on as one, while one of its
// backtests shared alone stays a backtest of its own.
func TestAComparisonIsOneReport(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, out)
		}
		return out
	}
	items := func(out map[string]any) []map[string]any {
		list := []map[string]any{}
		for _, item := range out["items"].([]any) {
			list = append(list, item.(map[string]any))
		}
		return list
	}
	insert := func(q string, args ...any) int64 {
		t.Helper()
		var id int64
		if err := f.app.S.DB.QueryRow(ctx, q+` RETURNING id`, args...).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	var me, other int64
	f.app.S.DB.QueryRow(ctx, `SELECT min(id) FROM users`).Scan(&me)
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','另一位','active','member')`)
	f.app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='another'`).Scan(&other)

	run := func(owner, version int64, state string, total float64) int64 {
		job := insert(`INSERT INTO jobs(kind,state) VALUES('backtest',$1)`, state)
		return insert(`INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version,result) VALUES($1,$2,$3,'2026-01-05','2026-10-20','test',
			CASE WHEN $4 THEN jsonb_build_object('performance',jsonb_build_object('complete',true,'total_return',$5::float8,'win_rate',0.5,'closed_trades',4)) END)`,
			owner, version, job, state == "completed", total)
	}
	// A strategy, its comparison of three combinations, and a backtest of its own before and after.
	comparison := func(owner int64, name string, finished bool) (batch int64, runs []int64, before, after int64) {
		d := research.DefaultDefinition()
		raw, _ := json.Marshal(d)
		sid := insert(`INSERT INTO strategies(user_id,name,draft) VALUES($1,$2,$3)`, owner, name, raw)
		plain := insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,1,$2)`, sid, raw)
		before = run(owner, plain, "completed", .3)
		batch = insert(`INSERT INTO backtest_batches(user_id,strategy_id,start_date,end_date,completed_at) VALUES($1,$2,'2026-01-05','2026-10-20',CASE WHEN $3 THEN now() END)`, owner, sid, finished)
		for i, total := range []float64{.1, .4, -.2} {
			d.Combo = &research.ComboSource{Name: fmt.Sprintf("組合%d", i+1)}
			raw, _ := json.Marshal(d)
			v := insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,$2,$3)`, sid, i+2, raw)
			state := "completed"
			if !finished && i == 2 {
				state = "running"
			}
			runs = append(runs, run(owner, v, state, total))
			if i == 0 {
				after = run(owner, plain, "completed", .2)
			}
			f.sql(t, `INSERT INTO backtest_batch_items(batch_id,place,name,version_id,run_id) VALUES($1,$2,$3,$4,$5)`, batch, i+1, d.Combo.Name, v, runs[i])
		}
		return
	}
	batch, runs, before, after := comparison(me, "我的比較", true)

	// One row, where its first backtest began, whatever else ran in between.
	list := call("GET", "/backtests", nil, 200)
	rows := items(list)
	if len(rows) != 3 || list["total"] != 3. || rows[0]["id"] != float64(after) || rows[1]["batch"] != float64(batch) || rows[2]["id"] != float64(before) {
		t.Fatal(list)
	}
	if r := rows[1]; r["name"] != "我的比較" || r["total"] != 3. || r["done"] != 3. || r["ended"] != 3. || r["completed"] != true || r["start"] != "2026-01-05" || r["best"].(map[string]any)["name"] != "組合2" || r["shared_at"] != nil {
		t.Fatal(r)
	}
	path := fmt.Sprintf("/backtest-batches/%d", batch)
	report := call("GET", path, nil, 200)
	if got := items(report); len(got) != 3 || got[2]["run"] != float64(runs[2]) || got[1]["performance"].(map[string]any)["total_return"] != .4 || got[0]["combo"].(map[string]any)["name"] != "組合1" {
		t.Fatal(got)
	}
	d := report["definition"].(map[string]any)
	if report["mine"] != true || report["thread"] != float64(runs[0]) || report["strategy"] == nil || d["initial_cash"] == nil || d["combo"] != nil || d["entry"] != nil {
		t.Fatal(report)
	}
	// Each of its backtests says which report it is in; one of none says nothing.
	if got := call("GET", fmt.Sprintf("/backtests/%d", runs[1]), nil, 200); got["batch"] != float64(batch) {
		t.Fatal(got["batch"])
	}
	if got := call("GET", fmt.Sprintf("/backtests/%d", before), nil, 200); got["batch"] != nil {
		t.Fatal(got["batch"])
	}

	// Shared as one. One shared alone does not share the report.
	call("PUT", fmt.Sprintf("/backtests/%d/sharing", runs[1]), map[string]any{"shared": true}, 200)
	if got := call("GET", path, nil, 200); got["shared_at"] != nil || got["shared_alone"] != 1. {
		t.Fatal(got)
	}
	call("PUT", path+"/sharing", map[string]any{}, 400)
	call("PUT", path+"/sharing", map[string]any{"shared": true}, 200)
	if n := f.count(t, `SELECT count(*) FROM backtests WHERE shared_at IS NOT NULL`); n != 3 {
		t.Fatal("shared", n)
	}
	if got := call("GET", path, nil, 200); got["shared_at"] == nil {
		t.Fatal(got)
	}
	call("PUT", path+"/sharing", map[string]any{"shared": false}, 200)
	if n := f.count(t, `SELECT count(*) FROM backtests WHERE shared_at IS NOT NULL`); n != 0 {
		t.Fatal("still shared", n)
	}

	// Another member's, as a member sees it: nothing until all of it is shared.
	theirs, theirRuns, _, _ := comparison(other, "別人的比較", true)
	path = fmt.Sprintf("/backtest-batches/%d", theirs)
	if got := call("GET", path, nil, 200); got["mine"] != false || got["strategy"] != nil || got["owner"] != "another" {
		t.Fatal("an administrator reads it", got)
	}
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, me)
	call("GET", path, nil, 404)
	call("PUT", path+"/sharing", map[string]any{"shared": true}, 404)
	f.sql(t, `UPDATE backtests SET shared_at=now() WHERE id=$1`, theirRuns[1])
	call("GET", path, nil, 404)
	if got := call("GET", fmt.Sprintf("/backtests/%d", theirRuns[1]), nil, 200); got["batch"] != nil {
		t.Fatal("led to a report not shared", got["batch"])
	}
	if got := items(call("GET", "/shared/backtests", nil, 200)); len(got) != 1 || got[0]["id"] != float64(theirRuns[1]) || got[0]["combo"] != "組合2" {
		t.Fatal(got)
	}
	f.sql(t, `UPDATE backtests SET shared_at=now() WHERE id=ANY($1)`, theirRuns)
	got := items(call("GET", "/shared/backtests", nil, 200))
	if len(got) != 1 || got[0]["batch"] != float64(theirs) || got[0]["owner"] != "another" || got[0]["best"].(map[string]any)["name"] != "組合2" {
		t.Fatal(got)
	}
	call("GET", path, nil, 200)
	// Its thread is one, and counts once for those who follow it.
	thread := fmt.Sprintf("/backtests/%d/comments", theirRuns[0])
	call("POST", thread, map[string]any{"body": "組合2 最好"}, 201)
	f.sql(t, `INSERT INTO backtest_comments(backtest_id,user_id,body,created_at) VALUES($1,$2,'謝謝',now()+interval '1 minute')`, theirRuns[0], other)
	if got := items(call("GET", "/shared/backtests", nil, 200)); got[0]["comments"] != 2. || got[0]["unread"] != 1. {
		t.Fatal(got)
	}
	f.sql(t, `UPDATE users SET status='suspended' WHERE id=$1`, other)
	call("GET", path, nil, 404)

	// One still running is listed with how far it is, and is not shared yet.
	open, _, _, _ := comparison(me, "還在跑", false)
	if r := items(call("GET", "/backtests", nil, 200))[1]; r["batch"] != float64(open) || r["completed"] != false || r["ended"] != 2. || r["total"] != 3. {
		t.Fatal(r)
	}
	call("PUT", fmt.Sprintf("/backtest-batches/%d/sharing", open), map[string]any{"shared": true}, 409)
}
