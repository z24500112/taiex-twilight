package httpapi

import (
	"encoding/json"
	"fmt"
	"testing"

	"twstock/internal/research"
)

// 策略優化模組: off until the member turns one on, and the member's alone.
func TestModulePreferences(t *testing.T) {
	f := recoverySetup(t)
	call := func(method string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, "/preferences/modules", body)
		if code != want {
			t.Fatalf("%s %v: %d %v", method, body, code, out)
		}
		m, _ := out["modules"].(map[string]any)
		return m
	}
	if m := call("GET", nil, 200); len(m) != len(strategyModules) || m["conditions"] != false {
		t.Fatal(m)
	}
	if m := call("PUT", map[string]any{"modules": map[string]bool{"conditions": true}}, 200); m["conditions"] != true {
		t.Fatal(m)
	}
	for _, bad := range []any{map[string]any{}, map[string]any{"modules": map[string]bool{"other": true}}, map[string]any{"modules": map[string]any{"conditions": "yes"}}} {
		call("PUT", bad, 400)
	}
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	f.sql(t, `INSERT INTO user_modules(user_id,value) SELECT id,'{"conditions":false}' FROM users WHERE username='another'`)
	if m := call("GET", nil, 200); m["conditions"] != true {
		t.Fatal(m)
	}
	if m := call("PUT", map[string]any{"modules": map[string]bool{"conditions": false}}, 200); m["conditions"] != false {
		t.Fatal(m)
	}
}

// 條件分析 of a backtest: read by whoever reads the backtest, no one else.
func TestBacktestConditions(t *testing.T) {
	f := recoverySetup(t)
	d := research.DefaultDefinition()
	raw, _ := json.Marshal(d)
	var run, other int64
	insert := func(owner string) (id int64) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(t.Context(), `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT id,'均線',$2 FROM users WHERE username=$1 RETURNING id,user_id),
			v AS (INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id),
			j AS (INSERT INTO jobs(kind,state,params,created_by) SELECT 'backtest','completed','{}',user_id FROM s RETURNING id)
			INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version,result) SELECT s.user_id,v.id,j.id,'2026-12-01','2026-12-22','test','{"positions":{"2317":{"entry_key":"2026-12-03"}}}' FROM s,v,j RETURNING id`, owner, raw).Scan(&id); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `INSERT INTO backtest_steps(run_id,step_key,equity,trades,diagnostics) VALUES
			($1,'2026-12-02','{"date":"2026-12-02"}','[{"symbol":"2330","side":"buy","key":"2026-12-02","evidence":{"op":"gt","left":12,"right":10,"result":true}}]','[]'),
			($1,'2026-12-03','{"date":"2026-12-03"}','[{"symbol":"2317","side":"buy","key":"2026-12-03","evidence":{"op":"gt","left":11,"right":10,"result":true}}]','[]'),
			($1,'2026-12-04','{"date":"2026-12-04"}','[{"symbol":"2330","side":"sell","key":"2026-12-04","profit":5,"held_days":2}]','[]')`, id)
		return
	}
	var me string
	if err := f.app.S.DB.QueryRow(t.Context(), `SELECT username FROM users WHERE id=$1`, f.uid).Scan(&me); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	run, other = insert(me), insert("another")
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/backtests/%d/conditions", run), nil)
	entries, _ := out["entries"].([]any)
	if code != 200 || len(entries) != 2 || len(out["terms"].([]any)) != 1 || len(out["groups"].([]any)) != 1 || len(out["operands"].([]any)) != 2 {
		t.Fatal(code, out)
	}
	if e := entries[0].(map[string]any); e["symbol"] != "2330" || e["trip"] != 0. || e["open"] != -1. || e["terms"] != "1" || e["groups"] != "1" {
		t.Fatal(e)
	}
	if e := entries[1].(map[string]any); e["symbol"] != "2317" || e["trip"] != -1. || e["open"] != 0. || e["terms"] != "1" {
		t.Fatal(e)
	}
	// Another member's: hidden from a member until it is shared.
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	path := fmt.Sprintf("/backtests/%d/conditions", other)
	if code, _ = otpHTTP(t, f.client, f.srv.URL, "GET", path, nil); code != 404 {
		t.Fatal(code)
	}
	f.sql(t, `UPDATE backtests SET shared_at=now() WHERE id=$1`, other)
	if code, _ = otpHTTP(t, f.client, f.srv.URL, "GET", path, nil); code != 200 {
		t.Fatal(code)
	}
}
