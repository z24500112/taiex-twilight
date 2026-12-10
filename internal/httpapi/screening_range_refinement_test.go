package httpapi

import (
	"context"
	"fmt"
	"testing"

	"twstock/internal/research"
)

// A refinement of a whole range run judges every trading day of that run,
// each day from the stocks the run matched that day, and its matches join a
// watchlist group in one step.
func TestScreeningRefinesAWholeRange(t *testing.T) {
	f := recoverySetup(t)
	// Six stocks over five trading days: stock n closes at 40n+10k on day k,
	// except the second day, when every stock closes at 1.
	f.sql(t, `INSERT INTO calendar SELECT 'all',d,true,'test' FROM generate_series('2026-11-02'::date,'2026-11-06','1 day') d;
		INSERT INTO instruments(symbol,name,market,kind,listed_on)
		SELECT (9700+n)::text,'測試'||n,'twse','stock','2020-01-01' FROM generate_series(1,6)n;
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision)
		SELECT symbol,date,p,p,p,p,'twse','test',1 FROM (
			SELECT symbol,date,CASE WHEN date='2026-11-03' THEN 1 ELSE (symbol::int-9700)*40+(date-'2026-11-02'::date)*10 END p
			FROM instruments CROSS JOIN calendar WHERE symbol BETWEEN '9701' AND '9706') q;`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	const runs = "/screening-runs"
	path := func(run map[string]any) string { return fmt.Sprintf("%s/%.0f", runs, run["id"]) }
	step := func(run map[string]any) {
		t.Helper()
		id, job := int64(run["id"].(float64)), int64(run["job_id"].(float64))
		f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, job)
		if err := (research.ScreenWorker{S: f.app.S}).Step(context.Background(), job, id); err != nil {
			t.Fatal(err)
		}
	}
	above := func(close float64) research.ScreenDefinition {
		d := research.DefaultScreen()
		d.Condition = research.Condition{Op: "gte", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: close}}
		d.Sort = research.Operand{Field: "close"}
		return d
	}
	// Each day's counts of a run, in day order.
	counts := func(run map[string]any, key string) []float64 {
		t.Helper()
		out := []float64{}
		for _, day := range request("GET", path(run), nil, 200)["days"].([]any) {
			out = append(out, day.(map[string]any)[key].(float64))
		}
		return out
	}
	same := func(got, want []float64) bool { return fmt.Sprint(got) == fmt.Sprint(want) }

	parent := request("POST", runs, map[string]any{"definition": above(100), "start": "2026-11-02", "end": "2026-11-06"}, 202)
	whole := func(run map[string]any, close float64) map[string]any {
		return map[string]any{"parent_run_id": run["id"], "scope": "range", "definition": above(close)}
	}
	// The whole range is refined once the whole range is done.
	request("POST", runs, whole(parent, 200), 409)
	step(parent)
	if got := counts(parent, "matched"); !same(got, []float64{4, 0, 5, 5, 5}) {
		t.Fatalf("parent matched %v", got)
	}
	if p := request("GET", path(parent), nil, 200); p["matched_symbols"] != 5.0 {
		t.Fatalf("parent symbols %v", p["matched_symbols"])
	}
	for _, bad := range []map[string]any{
		{"scope": "range", "definition": above(200)},
		{"parent_run_id": parent["id"], "scope": "range", "date": "2026-11-02", "definition": above(200)},
		{"parent_run_id": parent["id"], "scope": "range", "start": "2026-11-02", "end": "2026-11-06", "definition": above(200)},
		{"parent_run_id": parent["id"], "scope": "week", "definition": above(200)},
	} {
		request("POST", runs, bad, 400)
	}
	single := request("POST", runs, map[string]any{"definition": above(100), "date": "2026-11-06"}, 202)
	step(single)
	request("POST", runs, whole(single, 200), 400)
	if p := request("GET", path(single), nil, 200); p["matched_symbols"] != nil {
		t.Fatalf("a single day counts the range's symbols: %v", p["matched_symbols"])
	}

	child := request("POST", runs, whole(parent, 200), 202)
	// The candidates are each day's matches of the parent: 4+0+5+5+5.
	if child["total"] != 19.0 || child["date"] != "2026-11-06" {
		t.Fatal(child)
	}
	p := request("GET", path(child), nil, 200)
	if p["parent_run_id"] != parent["id"] || p["range_start"] != "2026-11-02" || p["range_end"] != "2026-11-06" || len(p["days"].([]any)) != 5 {
		t.Fatal(p)
	}
	if got := counts(child, "total"); !same(got, []float64{4, 0, 5, 5, 5}) {
		t.Fatalf("child candidates %v", got)
	}
	step(child)
	p = request("GET", path(child), nil, 200)
	if p["state"] != "completed" || p["matched_symbols"] != 3.0 {
		t.Fatal(p["state"], p["matched_symbols"])
	}
	// 200 or more: stocks 5 and 6 from the first day, stock 4 on the last. The
	// day without candidates is finished with nothing.
	if got := counts(child, "matched"); !same(got, []float64{2, 0, 2, 2, 3}) {
		t.Fatalf("child matched %v", got)
	}
	if got := counts(child, "unmatched"); !same(got, []float64{2, 0, 3, 3, 2}) {
		t.Fatalf("child unmatched %v", got)
	}
	for _, day := range p["days"].([]any) {
		if day.(map[string]any)["completed_at"] == nil {
			t.Fatalf("day left open: %v", day)
		}
	}
	// A day's list holds only that day's candidates: stock 2 passed the first
	// round from the third day on and is not judged on the first.
	first := request("GET", path(child)+"/results?date=2026-11-02&status=", nil, 200)
	if first["total"] != 4.0 {
		t.Fatalf("first day %v", first["total"])
	}
	for _, item := range first["items"].([]any) {
		if item.(map[string]any)["symbol"] == "9702" {
			t.Fatal("a stock the parent did not match that day was judged")
		}
	}

	// A refinement of the refinement, again over the whole range.
	third := request("POST", runs, whole(child, 240), 202)
	if third["total"] != 9.0 {
		t.Fatal(third)
	}
	step(third)
	if got := counts(third, "matched"); !same(got, []float64{1, 0, 1, 1, 2}) {
		t.Fatalf("third matched %v", got)
	}

	// The record list: the member's own condition screenings, newest first,
	// with what each matched; Pine Screener runs and other members' are left out.
	f.sql(t, `INSERT INTO users(username,display_name,password_hash,status) VALUES('other','其他會員',' ','active')`)
	f.sql(t, `WITH job AS (INSERT INTO jobs(kind,state,done,total) VALUES('screening','completed',0,0),('screening','completed',0,0) RETURNING id)
		INSERT INTO screening_runs(user_id,job_id,requested_date,date,definition,engine_version,revision,completed_at)
		SELECT u.id,job.id,'2026-11-06','2026-11-06',u.definition::jsonb,'test',1,now()
		FROM (SELECT id,row_number() OVER (ORDER BY id) n FROM job) job
		JOIN (VALUES(1,$1::bigint,'{"markets":["twse"],"pine":{"script_id":0,"name":"指標","timeframe":"1D","bars":500}}'),
			(2,(SELECT id FROM users WHERE username='other'),'{"markets":["twse"],"condition":{"op":"and","children":[]}}')) u(n,id,definition) ON u.n=job.n`, f.uid)
	list := request("GET", runs+"?page_size=3", nil, 200)
	items := list["items"].([]any)
	if list["total"] != 4.0 || len(items) != 3 {
		t.Fatalf("record list %v of %v", len(items), list["total"])
	}
	record := func(i int) map[string]any { return items[i].(map[string]any) }
	if record(0)["id"] != third["id"] || record(1)["id"] != child["id"] || record(2)["id"] != single["id"] {
		t.Fatalf("order %v %v %v", record(0)["id"], record(1)["id"], record(2)["id"])
	}
	// The refinement: five days, three stocks in all, three on its last day.
	if r := record(1); r["parent_run_id"] != parent["id"] || r["range_start"] != "2026-11-02" || r["days"] != 5.0 || r["matched"] != 3.0 ||
		r["matched_symbols"] != 3.0 || r["state"] != "completed" || r["completed_at"] == nil || r["definition"].(map[string]any)["condition"] == nil {
		t.Fatalf("refinement record %v", r)
	}
	// A single day has no count over a range.
	if r := record(2); r["range_start"] != nil || r["days"] != 1.0 || r["matched"] != 5.0 || r["matched_symbols"] != nil || r["date"] != "2026-11-06" {
		t.Fatalf("single-day record %v", r)
	}
	second := request("GET", runs+"?page_size=3&page=2", nil, 200)
	if rest := second["items"].([]any); second["total"] != 4.0 || len(rest) != 1 || rest[0].(map[string]any)["id"] != parent["id"] || rest[0].(map[string]any)["matched_symbols"] != 5.0 {
		t.Fatalf("second page %v", second)
	}
	if past := request("GET", runs+"?page_size=3&page=9", nil, 200); past["total"] != 4.0 || len(past["items"].([]any)) != 0 {
		t.Fatalf("page past the end %v", past)
	}

	// The whole range joins a watchlist group at once, each stock once.
	added := request("POST", path(child)+"/watchlist", map[string]any{"scope": "range", "new_group": "區間二次篩選"}, 200)
	if added["added"] != 3.0 || added["existing"] != 0.0 {
		t.Fatal(added)
	}
	if n := f.count(t, `SELECT count(*) FROM watchlist_group_members m JOIN watchlist_groups g ON g.id=m.group_id
		WHERE g.name='區間二次篩選' AND m.symbol IN ('9704','9705','9706')`); n != 3 {
		t.Fatalf("group members %d", n)
	}
}
