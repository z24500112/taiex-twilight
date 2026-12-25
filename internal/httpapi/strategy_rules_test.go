package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"twstock/internal/notify"
	"twstock/internal/research"
)

// 規則組合 of the strategy backtested in run: the combination that is its
// own set trades as it did, trade for trade; one of the comparison is queued
// at a time; the later ones take the first's screening; and the member is
// told once. The worker is running.
func comboBacktests(t *testing.T, f *recoveryFixture, d research.Definition, sid, run int64, start, end string) {
	t.Helper()
	ctx := context.Background()
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	// Rules from the set, and a second exit and an add of the member's own.
	made := map[string]int64{}
	rule := func(key, kind string, r research.Rule) int64 {
		t.Helper()
		out := request("POST", "/strategy-rules", map[string]any{"kind": kind, "name": key, "rule": r}, 200)
		made[key] = int64(out["id"].(float64))
		if out["version"] != 1. {
			t.Fatal(out)
		}
		return int64(out["version_id"].(float64))
	}
	set := research.SplitSet(research.ConditionSet{Entry: d.Entry, Exit: d.Exit})
	entry, exit := rule("進場甲", "entry", set["entry"]), rule("出場甲", "exit", set["exit"])
	six := 6
	longer := set["exit"]
	longer.HoldDays = &six
	exit2 := rule("抱六天", "exit", longer)
	add := rule("加碼甲", "add", research.Rule{Condition: &research.Condition{Op: "gt", Left: research.Operand{Field: "position_return"}, Right: research.Operand{Value: .01}}})
	request("POST", "/strategy-rules", map[string]any{"kind": "hold", "name": "空的", "rule": map[string]any{}}, 400)
	request("POST", "/strategy-rules", map[string]any{"kind": "entry", "name": " ", "rule": set["entry"]}, 400)

	combos := fmt.Sprintf("/strategies/%d/combos", sid)
	combo := func(name string, rules map[string]int64) map[string]any {
		return map[string]any{"name": name, "rules": rules}
	}
	request("POST", combos, map[string]any{"combos": []any{combo("缺出場", map[string]int64{"entry": entry})}}, 400)
	request("POST", combos, map[string]any{"combos": []any{combo("放錯", map[string]int64{"entry": exit, "exit": exit})}}, 400)
	out := request("POST", combos, map[string]any{"combos": []any{combo("原本", map[string]int64{"entry": entry, "exit": exit}),
		combo("抱久", map[string]int64{"entry": entry, "exit": exit2, "hold": 0}), combo("加碼", map[string]int64{"entry": entry, "exit": exit2, "add": add})}}, 201)
	ids := []int64{}
	for _, id := range out["ids"].([]any) {
		ids = append(ids, int64(id.(float64)))
	}

	f.sql(t, `CREATE TABLE screened_rows(run_id bigint, n bigint);
		CREATE FUNCTION note_screened() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO screened_rows SELECT run_id,count(*) FROM made GROUP BY 1; RETURN NULL; END $$;
		CREATE TRIGGER note_screened AFTER INSERT ON backtest_screen_stocks REFERENCING NEW TABLE AS made FOR EACH STATEMENT EXECUTE FUNCTION note_screened();`)
	body := map[string]any{"combos": ids, "start": start, "end": end}
	if check := request("POST", fmt.Sprintf("/strategies/%d/combo-check", sid), body, 200); check["start"] == nil {
		t.Fatal(check)
	}
	request("POST", fmt.Sprintf("/strategies/%d/combo-backtests", sid), map[string]any{"combos": []int64{}, "start": start, "end": end}, 400)
	request("POST", fmt.Sprintf("/strategies/%d/combo-backtests", sid), map[string]any{"combos": []int64{ids[0], ids[0]}, "start": start, "end": end}, 400)
	batch := int64(request("POST", fmt.Sprintf("/strategies/%d/combo-backtests", sid), body, 202)["id"].(float64))
	request("POST", fmt.Sprintf("/strategies/%d/combo-backtests", sid), body, 409)
	finished := false
	for deadline := time.Now().Add(150 * time.Second); !finished && time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if n := f.count(t, `SELECT count(*) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id JOIN jobs j ON j.id=b.job_id WHERE i.batch_id=$1 AND j.state IN ('queued','running','waiting')`, batch); n > 1 {
			t.Fatal("queued at once", n)
		}
		f.app.S.DB.QueryRow(ctx, `SELECT completed_at IS NOT NULL FROM backtest_batches WHERE id=$1`, batch).Scan(&finished)
	}
	if n := f.count(t, `SELECT count(*) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id JOIN jobs j ON j.id=b.job_id WHERE i.batch_id=$1 AND j.state='completed'`, batch); !finished || n != 3 {
		t.Fatal("finished", finished, n)
	}
	runs := make([]int64, 3)
	for i := range runs {
		f.app.S.DB.QueryRow(ctx, `SELECT run_id FROM backtest_batch_items WHERE batch_id=$1 AND place=$2`, batch, i+1).Scan(&runs[i])
	}
	same := func(what, q string, a, b int64) bool {
		t.Helper()
		var x, y string
		if err := f.app.S.DB.QueryRow(ctx, q, a).Scan(&x); err != nil {
			t.Fatal(what, err)
		}
		f.app.S.DB.QueryRow(ctx, q, b).Scan(&y)
		return x == y && x != ""
	}
	trades := `SELECT COALESCE(string_agg(step_key||trades::text||(equity->>'equity'),'' ORDER BY step_key),'') FROM backtest_steps WHERE run_id=$1`
	if !same("trades", trades, run, runs[0]) {
		t.Fatal("the combination of the strategy's own set trades differently")
	}
	if same("trades", trades, runs[0], runs[1]) || same("trades", trades, runs[1], runs[2]) {
		t.Fatal("other rules, the same trades")
	}
	for i, r := range runs {
		if !same("pool", `SELECT string_agg(symbol||matched::text||unknown::text,'' ORDER BY symbol)||(SELECT days::text FROM backtest_pools WHERE run_id=$1) FROM backtest_screen_stocks WHERE run_id=$1`, run, r) {
			t.Fatal("pool", i)
		}
		// Its own screening saves a stock at a time; a shared one, all at once.
		want := 3
		if i > 0 {
			want = 1
		}
		if n := f.count(t, `SELECT count(*) FROM screened_rows WHERE run_id=$1`, r); n != want {
			t.Fatal("screened", i, n)
		}
	}

	// The page: each at the versions it ran with, though a rule changes.
	changed := longer
	eight := 8
	changed.HoldDays = &eight
	path := fmt.Sprintf("/strategy-rules/%d", made["抱六天"])
	if out := request("PUT", path, map[string]any{"name": "抱久一點", "rule": changed}, 200); out["version"] != 2. {
		t.Fatal(out)
	}
	if out := request("PUT", path, map[string]any{"name": "抱八天", "rule": changed}, 200); out["version"] != 2. {
		t.Fatal("a new name is not a new version", out)
	}
	page := request("GET", combos, nil, 200)
	second := page["items"].([]any)[1].(map[string]any)["rules"].(map[string]any)["exit"].(map[string]any)
	if second["version"] != 1. || second["latest"] != 2. || second["name"] != "抱八天" || second["rule"].(map[string]any)["hold_days"] != 6. {
		t.Fatal(second)
	}
	if row := page["batches"].([]any)[0].(map[string]any); row["batch"] != float64(batch) || row["total"] != 3. || row["ended"] != 3. {
		t.Fatal(row)
	}
	item := request("GET", fmt.Sprintf("/backtest-batches/%d", batch), nil, 200)["items"].([]any)[1].(map[string]any)
	if item["name"] != "抱久" || item["state"] != "completed" || item["combo"].(map[string]any)["rules"].([]any)[1].(map[string]any)["name"] != "抱六天" || item["performance"] == nil {
		t.Fatal(item)
	}
	request("DELETE", path, nil, 409)

	// Told once, for the whole; the runs of it are not told one by one.
	told := []notify.Delivery{}
	if err := notify.Tasks(ctx, f.app.S, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
		told = append(told, d)
		return d, nil
	}); err != nil {
		t.Fatal(err)
	}
	mine := 0
	for _, d := range told {
		if d.Task.Kind == notify.KindBacktestBatch {
			mine++
			if d.Task.Run != batch || d.Task.Rule != sid || !strings.Contains(d.Body, "完成 3／3 個組合") || !strings.Contains(d.Body, "總報酬最高：") || !strings.HasSuffix(d.Body, "不是投資建議。") {
				t.Fatalf("%+v", d)
			}
		} else if d.Task.Kind == "backtest" && d.Task.Run != run {
			t.Fatalf("%+v", d)
		}
	}
	seconds := 0.
	f.app.S.DB.QueryRow(ctx, `SELECT extract(epoch FROM completed_at-created_at)::float8 FROM backtest_batches WHERE id=$1`, batch).Scan(&seconds)
	if mine != 1 && seconds >= 30 {
		t.Fatal("told", mine, told)
	}

	// Changing and removing a combination; a rule no one uses can go.
	third := fmt.Sprintf("/strategy-combos/%d", ids[2])
	request("PUT", third, map[string]any{"name": "不加碼", "enabled": false, "rules": map[string]int64{"entry": entry, "exit": exit}}, 200)
	request("DELETE", fmt.Sprintf("/strategy-rules/%d", made["加碼甲"]), nil, 200)
	request("PUT", third, map[string]any{"name": "不加碼", "rules": map[string]int64{"entry": entry, "exit": exit, "add": add}}, 400)
	request("DELETE", third, nil, 200)
	request("DELETE", third, nil, 404)

	// A copy of a combination's backtest is an ordinary strategy.
	copied := int64(request("POST", fmt.Sprintf("/backtests/%d/copy-strategy", runs[1]), map[string]any{}, 201)["id"].(float64))
	var raw []byte
	f.app.S.DB.QueryRow(ctx, `SELECT draft FROM strategies WHERE id=$1`, copied).Scan(&raw)
	var draft research.Definition
	if json.Unmarshal(raw, &draft); draft.Combo != nil || draft.ConditionSets()[0].HoldDays != 6 {
		t.Fatal(string(raw))
	}
}

// Stopping a comparison: the one under way ends, no other begins. And
// nothing here is another member's.
func TestComboBatchStopsAndIsPrivate(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	d := research.DefaultDefinition()
	d.Symbols = []string{"9999"}
	sid := int64(request("POST", "/strategies", map[string]any{"name": "停止", "definition": d}, 200)["id"].(float64))
	version := func(kind string, c research.Condition) int64 {
		return int64(request("POST", "/strategy-rules", map[string]any{"kind": kind, "name": kind, "rule": research.Rule{Condition: &c}}, 200)["version_id"].(float64))
	}
	rules := map[string]int64{"entry": version("entry", d.Entry), "exit": version("exit", d.Exit)}
	out := request("POST", fmt.Sprintf("/strategies/%d/combos", sid), map[string]any{"combos": []any{map[string]any{"name": "一", "rules": rules}, map[string]any{"name": "二", "rules": rules}}}, 201)
	run := func(want int) int64 {
		id, _ := request("POST", fmt.Sprintf("/strategies/%d/combo-backtests", sid), map[string]any{"combos": out["ids"], "start": "2026-06-01", "end": "2026-06-30"}, want)["id"].(float64)
		return int64(id)
	}
	batch := run(202)
	request("DELETE", fmt.Sprintf("/backtest-batches/%d", batch), nil, 200)
	request("DELETE", fmt.Sprintf("/backtest-batches/%d", batch), nil, 404)
	worker, stop := context.WithTimeout(ctx, 20*time.Second)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	wait := func(q string, args ...any) {
		t.Helper()
		for deadline := time.Now().Add(15 * time.Second); f.count(t, q, args...) == 0; time.Sleep(50 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("waited for", q)
			}
		}
	}
	wait(`SELECT count(*) FROM backtest_batches WHERE id=$1 AND completed_at IS NOT NULL`, batch)
	if n := f.count(t, `SELECT count(*) FROM backtests`); n != 0 {
		t.Fatal("a stopped comparison began", n)
	}
	// One that cannot run does not hold up the next.
	batch = run(202)
	wait(`SELECT count(*) FROM backtest_batches WHERE id=$1 AND completed_at IS NOT NULL`, batch)
	if n := f.count(t, `SELECT count(*) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id JOIN jobs j ON j.id=b.job_id WHERE i.batch_id=$1 AND j.state='needs_input'`, batch); n != 2 {
		t.Fatal(n)
	}

	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member');
		UPDATE strategies SET user_id=(SELECT id FROM users WHERE username='another'); UPDATE strategy_rules SET user_id=(SELECT id FROM users WHERE username='another');
		UPDATE backtest_batches SET user_id=(SELECT id FROM users WHERE username='another'),completed_at=NULL;`)
	combo := int64(out["ids"].([]any)[0].(float64))
	if items := request("GET", "/strategy-rules", nil, 200)["items"]; items != nil && len(items.([]any)) != 0 {
		t.Fatal(items)
	}
	var rule int64
	f.app.S.DB.QueryRow(ctx, `SELECT min(id) FROM strategy_rules`).Scan(&rule)
	request("GET", fmt.Sprintf("/strategies/%d/combos", sid), nil, 404)
	request("POST", fmt.Sprintf("/strategies/%d/combos", sid), map[string]any{"combos": []any{map[string]any{"name": "一", "rules": rules}}}, 404)
	request("PUT", fmt.Sprintf("/strategy-combos/%d", combo), map[string]any{"name": "一", "rules": rules}, 404)
	request("DELETE", fmt.Sprintf("/strategy-combos/%d", combo), nil, 404)
	request("PUT", fmt.Sprintf("/strategy-rules/%d", rule), map[string]any{"name": "一", "rule": research.Rule{Condition: &d.Entry}}, 404)
	request("DELETE", fmt.Sprintf("/strategy-rules/%d", rule), nil, 404)
	request("DELETE", fmt.Sprintf("/backtest-batches/%d", batch), nil, 404)
	run(404)
	// Nor can another's rule go into a combination of one's own.
	own := int64(request("POST", "/strategies", map[string]any{"name": "自己的", "definition": d}, 200)["id"].(float64))
	request("POST", fmt.Sprintf("/strategies/%d/combos", own), map[string]any{"combos": []any{map[string]any{"name": "一", "rules": rules}}}, 400)
}
