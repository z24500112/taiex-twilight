package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"twstock/internal/research"
	"twstock/internal/store"
)

func testScreeningAPI(t *testing.T, s *store.Store, request testRequest) {
	ctx := context.Background()
	exec := func(q string) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market,listed_on,delisted_on) VALUES('9781','screen historical','twse','2020-01-01','2026-10-25'),('9782','missing price','twse','2020-01-01',NULL);
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT '9781',d,100,101,99,100,1234567,123456700,'twse','test',7 FROM generate_series('2026-09-01'::date,'2026-10-20','1 day')d;`)
	d := research.DefaultScreen()
	d.Symbols = []string{"9781", "9782"}
	d.Condition = research.Condition{Op: "or", Children: []research.Condition{{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}, {Op: "gt", Left: research.Operand{Field: "eps"}, Right: research.Operand{Value: 0.}}}}
	code, out := request("POST", "/screeners", map[string]any{"name": "選股測試", "definition": d}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	sid := int64(out["id"].(float64))
	code, out = request("GET", fmt.Sprintf("/screeners/%d", sid), nil, false, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	code, _ = request("POST", "/screening-runs", map[string]any{"date": "2026-10-20", "definition": d}, false, "")
	if code != 403 {
		t.Fatal("csrf", code)
	}
	code, out = request("POST", "/screening-runs", map[string]any{"date": "2026-10-20", "definition": d}, true, "")
	if code != 202 || out["total"] != float64(2) {
		t.Fatal(code, out)
	}
	rid := int64(out["id"].(float64))
	jid := int64(out["job_id"].(float64))
	worker := research.ScreenWorker{S: s}
	exec(fmt.Sprintf(`UPDATE jobs SET state='paused' WHERE id=%d`, jid))
	if e := worker.Step(ctx, jid, rid); e != nil {
		t.Fatal(e)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM screening_results WHERE run_id=$1`, rid).Scan(&n)
	if n != 0 {
		t.Fatal("paused work mutated")
	}
	exec(fmt.Sprintf(`UPDATE jobs SET state='running' WHERE id=%d`, jid))
	if e := worker.Step(ctx, jid, rid); e != nil {
		t.Fatal(e)
	}
	code, out = request("GET", fmt.Sprintf("/screening-runs/%d/results?status=matched", rid), nil, false, "")
	if code != 200 || out["total"] != float64(1) {
		t.Fatal(code, out)
	}
	item := out["items"].([]any)[0].(map[string]any)
	if item["symbol"] != "9781" || item["volume_lots"] != 1234.567 || len(item["missing"].([]any)) == 0 {
		t.Fatal(item)
	}
	full, e := research.Load(ctx, s, d.Research(), research.Instrument{Symbol: "9781", Market: "twse", Kind: "stock", Listed: "2020-01-01", Delisted: "2026-10-25"}, "2026-10-20", "2026-10-20")
	if e != nil {
		t.Fatal(e)
	}
	expected := research.Evaluate(d.Condition, full.Daily, len(full.Daily)-1)
	a, _ := json.Marshal(expected)
	var expectedMap any
	json.Unmarshal(a, &expectedMap)
	if !reflect.DeepEqual(expectedMap, item["explanation"]) {
		t.Fatal("screen differs from preview", expectedMap, item["explanation"])
	}
	// Simulate a persisted first batch, then restart with its checkpoint.
	code, resumed := request("POST", "/screening-runs", map[string]any{"date": "2026-10-20", "definition": d}, true, "")
	if code != 202 {
		t.Fatal(code, resumed)
	}
	rid2, jid2 := int64(resumed["id"].(float64)), int64(resumed["job_id"].(float64))
	exec(fmt.Sprintf(`INSERT INTO screening_results(run_id,date,symbol,status,sort_value,payload) SELECT %d,date,symbol,status,sort_value,payload FROM screening_results WHERE run_id=%d AND symbol='9781'; UPDATE jobs SET state='running',done=1,checkpoint='{"last_symbol":"9781"}' WHERE id=%d`, rid2, rid, jid2))
	if e := worker.Step(ctx, jid2, rid2); e != nil {
		t.Fatal(e)
	}
	var same bool
	s.DB.QueryRow(ctx, `SELECT a.payload=b.payload FROM screening_results a JOIN screening_results b USING(symbol) WHERE a.run_id=$1 AND b.run_id=$2 AND a.symbol='9781'`, rid, rid2).Scan(&same)
	if !same {
		t.Fatal("resume recomputed a completed symbol")
	}
	s.DB.QueryRow(ctx, `SELECT done FROM jobs WHERE id=$1 AND state='completed'`, jid2).Scan(&n)
	if n != 2 {
		t.Fatal("resume duplicated or skipped results", n)
	}
	// Compare finite and recursive warm-up with the same preview engine.
	exec(`INSERT INTO instruments(symbol,name,market,listed_on) VALUES('9783','window parity','twse','2020-01-01');
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT '9783',d,100+sin(extract(doy from d)),110,90,100+sin(extract(doy from d)),100000,10000000,'twse','test',1 FROM generate_series('2025-01-01'::date,'2026-10-20','1 day')d`)
	for _, field := range []string{"sma", "ema", "k", "squeeze"} {
		check := research.DefaultScreen()
		o := research.Operand{Field: field}
		if field == "sma" || field == "ema" {
			o.Period = 50
			o.Lag = 3
			o.Aggregate = "mean"
			o.Window = 5
		}
		check.Condition = research.Condition{Op: "eq", Left: o, Right: o}
		inst := research.Instrument{Symbol: "9783", Market: "twse", Kind: "stock", Listed: "2020-01-01"}
		full, e := research.Load(ctx, s, check.Research(), inst, "2026-10-20", "2026-10-20")
		if e != nil {
			t.Fatal(e)
		}
		quick, e := research.LoadScreen(ctx, s, check.Research(), inst, "2026-10-20")
		if e != nil {
			t.Fatal(e)
		}
		want := research.Value(full.Daily, len(full.Daily)-1, o)
		got := research.Value(quick.Daily, len(quick.Daily)-1, o)
		if want == nil || !reflect.DeepEqual(want, got) {
			t.Fatal("warm-up mismatch", field, want, got)
		}
		result := research.ScreenEvaluate(check, quick, "2026-10-20")
		if result["operands"].([]map[string]any)[0]["value"] != got {
			t.Fatal("operand display differs", field)
		}
		if field == "sma" && len(quick.Daily) >= len(full.Daily) {
			t.Fatal("finite window not reduced")
		}
	}
	before, _ := json.Marshal(out)
	exec(`UPDATE prices SET close=99,revision=8 WHERE symbol='9781'`)
	_, out = request("GET", fmt.Sprintf("/screening-runs/%d/results?status=matched", rid), nil, false, "")
	after, _ := json.Marshal(out)
	if string(before) != string(after) {
		t.Fatal("stored results changed")
	}
	code, out = request("GET", fmt.Sprintf("/screening-runs/%d/results?status=unknown", rid), nil, false, "")
	if code != 200 || out["total"] != float64(1) {
		t.Fatal(code, out)
	}
	code, _ = request("POST", fmt.Sprintf("/jobs/%d/control", jid), map[string]any{"action": "retry"}, true, "")
	if code != 409 {
		t.Fatal("completed run mutable", code)
	}
	exec(`INSERT INTO users(username,password_hash,status) VALUES('screen-other','test-only','active')`)
	var other int64
	s.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='screen-other'`).Scan(&other)
	exec(fmt.Sprintf(`UPDATE screeners SET user_id=%d WHERE id=%d;UPDATE screening_runs SET user_id=%d WHERE id=%d;UPDATE jobs SET created_by=%d WHERE id=%d`, other, sid, other, rid, other, jid))
	// An administrator reads every member's results from the data center
	// (user, 2026-12-21), with whose they are; a member reads only their own.
	results := []string{fmt.Sprintf("/screening-runs/%d", rid), fmt.Sprintf("/screening-runs/%d/results", rid), fmt.Sprintf("/screening-runs/%d/results/9781", rid)}
	for _, path := range results {
		code, out = request("GET", path, nil, false, "")
		if code != 200 || path == results[0] && (out["mine"] != false || out["owner"] != "screen-other") {
			t.Fatal("administrator reads", path, code, out)
		}
	}
	code, _ = request("GET", fmt.Sprintf("/screeners/%d", sid), nil, false, "")
	if code != 404 {
		t.Fatal("template ownership", code)
	}
	code, _ = request("POST", fmt.Sprintf("/screening-runs/%d/watchlist", rid), map[string]any{"group_ids": []int64{1}}, true, "")
	if code != 404 {
		t.Fatal("administrator adds another's run", code)
	}
	exec(`UPDATE users SET role='member' WHERE username='tester'`)
	for _, path := range results {
		code, _ = request("GET", path, nil, false, "")
		if code != 404 {
			t.Fatal("ownership", path, code)
		}
	}
	exec(`UPDATE users SET role='admin' WHERE username='tester'`)
	// The data center is the administrators' page: it lists and controls every
	// member's jobs.
	code, _ = request("GET", fmt.Sprintf("/jobs/%d", jid), nil, false, "")
	if code != 200 {
		t.Fatal("administrator job view", code)
	}
	code, _ = request("POST", fmt.Sprintf("/jobs/%d/control", jid), map[string]any{"action": "resume"}, true, "")
	if code == 404 {
		t.Fatal("administrator job control", code)
	}
}
