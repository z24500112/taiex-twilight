package httpapi

import (
	"context"
	"fmt"
	"testing"

	"twstock/internal/research"
)

// A member deletes their own 選股紀錄: every stock of one goes, another's, one
// of the Pine Screener and one still running stay; a refinement of a deleted
// one keeps its result, and a 選股範本 that ran by itself does not run again.
func TestDeleteScreening(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO calendar SELECT 'all',d,true,'test' FROM generate_series('2026-11-02'::date,'2026-11-06','1 day') d;
		INSERT INTO instruments(symbol,name,market,kind,listed_on) SELECT (9700+n)::text,'測試'||n,'twse','stock','2020-01-01' FROM generate_series(1,6)n;
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision) SELECT symbol,date,p,p,p,p,'twse','test',1 FROM (
			SELECT symbol,date,(symbol::int-9700)*40 p FROM instruments CROSS JOIN calendar WHERE symbol BETWEEN '9701' AND '9706') q;`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	above := func(close float64) research.ScreenDefinition {
		d := research.DefaultScreen()
		d.Condition = research.Condition{Op: "gte", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: close}}
		return d
	}
	start := func(body map[string]any) (run, job int64) {
		t.Helper()
		out := request("POST", "/screening-runs", body, 202)
		return int64(out["id"].(float64)), int64(out["job_id"].(float64))
	}
	finish := func(run, job int64) {
		t.Helper()
		f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, job)
		if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, job, run); err != nil {
			t.Fatal(err)
		}
	}
	path := func(run int64) string { return fmt.Sprintf("/screening-runs/%d", run) }
	left := func(run int64) (rows int) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM screening_runs WHERE id=$1)+(SELECT count(*) FROM screening_run_days WHERE run_id=$1)+(SELECT count(*) FROM screening_results WHERE run_id=$1)`, run).Scan(&rows); err != nil {
			t.Fatal(err)
		}
		return rows
	}
	job := func(id int64) (state, message string, linked bool) {
		f.app.S.DB.QueryRow(ctx, `SELECT state,message,params ? 'run_id' FROM jobs WHERE id=$1`, id).Scan(&state, &message, &linked)
		return
	}

	week := map[string]any{"definition": above(100), "start": "2026-11-02", "end": "2026-11-06"}
	kept, keptJob := start(week)
	finish(kept, keptJob)
	parent, parentJob := start(week)
	for _, state := range []string{"queued", "running", "waiting"} {
		f.sql(t, `UPDATE jobs SET state=$1 WHERE id=$2`, state, parentJob)
		request("DELETE", path(parent), nil, 409)
	}
	finish(parent, parentJob)
	if left(parent) != 1+5+30 {
		t.Fatal(left(parent))
	}

	// Not while what refines it is still being judged; afterwards the
	// refinement stays as it was, and says what it came from is gone.
	child, childJob := start(map[string]any{"definition": above(200), "parent_run_id": parent, "scope": "range"})
	request("DELETE", path(parent), nil, 409)
	f.sql(t, `UPDATE jobs SET state='paused' WHERE id=$1`, childJob)
	request("DELETE", path(parent), nil, 409)
	finish(child, childJob)
	before := request("GET", path(child), nil, 200)
	if before["parent_deleted"] != false || before["parent_run_id"] != float64(parent) {
		t.Fatal(before["parent_deleted"], before["parent_run_id"])
	}
	request("DELETE", path(parent), nil, 200)
	request("DELETE", path(parent), nil, 404)
	request("GET", path(parent), nil, 404)
	if state, message, linked := job(parentJob); left(parent) != 0 || left(kept) != 36 || state != "completed" || message != "選股結果已刪除" || linked {
		t.Fatal(left(parent), left(kept), state, message, linked)
	}
	after := request("GET", path(child), nil, 200)
	if after["parent_deleted"] != true || after["parent_run_id"] != float64(parent) || after["matched_symbols"] != before["matched_symbols"] || fmt.Sprint(after["days"]) != fmt.Sprint(before["days"]) {
		t.Fatal(after)
	}
	listed := map[float64]map[string]any{}
	for _, item := range request("GET", "/screening-runs?page=1&page_size=50", nil, 200)["items"].([]any) {
		listed[item.(map[string]any)["id"].(float64)] = item.(map[string]any)
	}
	if len(listed) != 2 || listed[float64(child)]["parent_deleted"] != true || listed[float64(kept)]["parent_deleted"] != false {
		t.Fatal(listed)
	}
	// It can be refined further, and deleted too.
	grandchild, grandchildJob := start(map[string]any{"definition": above(240), "parent_run_id": child, "scope": "range"})
	finish(grandchild, grandchildJob)
	request("DELETE", path(child), nil, 200)

	// One that stopped halfway leaves nothing to run again.
	stuck, stuckJob := start(week)
	f.sql(t, `UPDATE jobs SET state='paused' WHERE id=$1`, stuckJob)
	request("DELETE", path(stuck), nil, 200)
	if state, _, _ := job(stuckJob); state != "cancelled" {
		t.Fatal(state)
	}

	// The day a 選股範本 ran by itself stays over with.
	screener := int64(request("POST", "/screeners", map[string]any{"name": "自動", "definition": above(100)}, 200)["id"].(float64))
	auto, autoJob := start(map[string]any{"definition": above(100), "date": "2026-11-06"})
	finish(auto, autoJob)
	f.sql(t, `INSERT INTO screening_auto(screener_id,user_id,enabled,channels,last_date,last_state,last_run_id) SELECT $1,user_id,true,'["browser"]','2026-11-06','run',$2 FROM screeners WHERE id=$1`, screener, auto)
	request("DELETE", path(auto), nil, 200)
	var over, linked bool
	if err := f.app.S.DB.QueryRow(ctx, `SELECT last_date='2026-11-06' AND last_state='run',last_run_id IS NOT NULL FROM screening_auto WHERE screener_id=$1`, screener).Scan(&over, &linked); err != nil || !over || linked {
		t.Fatal(err, over, linked)
	}
	if state := request("GET", fmt.Sprintf("/screeners/%d/auto", screener), nil, 200); state == nil {
		t.Fatal(state)
	}

	// Another member's, and one of the Pine Screener, which has its own list.
	f.sql(t, `INSERT INTO users(username,password_hash,role,status,email) VALUES('another','x','member','active','another@example.test')`)
	f.sql(t, `UPDATE screening_runs SET user_id=(SELECT id FROM users WHERE username='another') WHERE id=$1`, kept)
	request("DELETE", path(kept), nil, 404)
	f.sql(t, `UPDATE screening_runs SET definition=definition||'{"pine":{}}' WHERE id=$1`, grandchild)
	request("DELETE", path(grandchild), nil, 404)
	if left(kept) != 36 || left(grandchild) == 0 {
		t.Fatal(left(kept), left(grandchild))
	}
}
