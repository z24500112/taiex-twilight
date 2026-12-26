package httpapi

import (
	"context"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"twstock/internal/pinenotify"
	"twstock/internal/pinescreen"
	"twstock/internal/research"
)

// textRunner stands in for a Pine host: it reads the stock, and writes what
// the test says on its candle.
type textRunner struct {
	mu   sync.Mutex
	runs []string
	// slow is how long a stock takes, for the site preview.
	slow  time.Duration
	texts map[string]string
	stale map[string]bool
	fails map[string]bool
}

func (r *textRunner) Run(ctx context.Context, job pinescreen.Job, read pinescreen.Reader) (pinescreen.Result, error) {
	time.Sleep(r.slow)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.runs = append(r.runs, job.Symbol)
	// What a script with minute candles is calculated from: every answer has
	// to be the same to the next who asks.
	for _, path := range []string{"/instruments/" + job.Symbol + "?date=" + job.Date, "/prices/" + job.Symbol + "?history=all&end=" + job.Date + "&volume_basis=twse_non_block",
		"/pine-adjustments/TWSE%3A" + job.Symbol + "?mode=default&from=2026-12-14&end=" + job.Date, "/realtime/candles/" + job.Symbol + "?date=" + job.Date + "&interval=1&include_closing_auction=false",
		"/realtime/candles/" + job.Symbol + "?date=" + job.Date + "&interval=5&include_closing_auction=false", "/realtime/candles/" + job.Symbol + "/date?date=2026-09-24&afterhours=false"} {
		if status, body := read(ctx, path); status != 200 {
			return pinescreen.Result{Error: path + "：" + string(body)}, nil
		}
	}
	if r.fails[job.Symbol] {
		return pinescreen.Result{Error: "第 3 行：除以零"}, nil
	}
	day, _ := time.ParseInLocation("2006-01-02 15:04", job.Date+" 09:00", time.FixedZone("Asia/Taipei", 8*3600))
	if r.stale[job.Symbol] {
		day = day.AddDate(0, 0, -1)
	}
	out := pinescreen.Result{Time: day.UnixMilli(), Bars: 500, Requests: []pinescreen.Request{{Symbol: job.Symbol, Timeframe: "1"}}}
	if text := r.texts[job.Symbol]; text != "" {
		out.Labels = []pinescreen.Label{{Text: text}}
	}
	return out, nil
}

func (r *textRunner) Analyze(_ context.Context, source string, _ pinescreen.Reader) (pinescreen.Analysis, error) {
	if strings.Contains(source, "壞掉") {
		return pinescreen.Analysis{Error: "第 2 行：語法錯誤"}, nil
	}
	return pinescreen.Analysis{Title: "示範腳本", Sinks: 1, Dynamic: true, Candidates: []pinescreen.Candidate{{Text: "帶量主攻", Kinds: []string{"label"}, Lines: []int{4}},
		{Text: "過熱", Kinds: []string{"label"}, Lines: []int{6}}, {Text: "底部翻多", Kinds: []string{"shape"}, Lines: []int{8}, Dynamic: true}}}, nil
}

func (r *textRunner) Runtime() string { return "fixture" }

func (r *textRunner) take() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := r.runs
	r.runs = nil
	slices.Sort(out)
	return out
}

const screeningScript = "//@version=6\nindicator(\"示範腳本\", overlay=true)\nif close > open\n    label.new(bar_index, high, \"帶量主攻\")"

func TestScreeningTexts(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	autoScreenMarket(t, f)
	ctx := context.Background()
	db := f.app.S.DB
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	runner := &textRunner{texts: map[string]string{"9012": "帶量主攻\n第二行", "9015": "帶量主攻", "9020": "過熱"},
		stale: map[string]bool{"9016": true}, fails: map[string]bool{"9017": true}}
	engine := "engine-1"
	scripts := &pinenotify.Worker{S: f.app.S, Batch: []pinenotify.Runner{runner}, Quick: runner, Read: f.app.PineScreenReader(), Engines: func(context.Context) string { return engine }}
	calculate := func() {
		t.Helper()
		for range 400 {
			if _, err := scripts.ScreeningsStep(ctx); err != nil {
				t.Fatal(err)
			}
			if f.count(t, `SELECT count(*) FROM screening_texts WHERE state='running' OR state='queued' AND wanted_at>now()-interval '45 seconds'`) == 0 {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("the scripts are not calculated")
	}
	step := func(job, run int64) string {
		t.Helper()
		f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1 AND state='queued'`, job)
		if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, job, run); err != nil {
			t.Fatal(err)
		}
		var state string
		if err := db.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, job).Scan(&state); err != nil {
			t.Fatal(err)
		}
		return state
	}

	// A script is kept once by its hash and its texts are read.
	call("POST", "/screening-scripts", map[string]any{"source": "//@version=5\nindicator('x')"}, 400)
	call("POST", "/screening-scripts", map[string]any{"script_id": 99}, 404)
	kept := call("POST", "/screening-scripts", map[string]any{"source": screeningScript}, 201)
	script := kept["script"].(string)
	if kept["analysis_state"] != "pending" || kept["source"] != nil || call("POST", "/screening-scripts", map[string]any{"source": screeningScript}, 201)["script"] != script {
		t.Fatal(kept)
	}
	if worked, err := scripts.QuickStep(ctx); err != nil || !worked {
		t.Fatal(worked, err)
	}
	kept = call("GET", "/screening-scripts/"+script, nil, 200)
	if kept["analysis_state"] != "done" || kept["analysis"].(map[string]any)["title"] != "示範腳本" || len(kept["seen"].([]any)) != 0 {
		t.Fatal(kept)
	}
	call("GET", "/screening-scripts/"+strings.Repeat("0", 64), nil, 404)
	broken := call("POST", "/screening-scripts", map[string]any{"source": screeningScript + "\n// 壞掉"}, 201)["script"].(string)
	if _, err := scripts.QuickStep(ctx); err != nil {
		t.Fatal(err)
	}

	text := func(script, match string, phrases ...string) map[string]any {
		return map[string]any{"op": "pine_text", "text": map[string]any{"script": script, "name": "示範", "match": match, "phrases": phrases}}
	}
	above := func(v int) map[string]any {
		return map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": v}}
	}
	group := func(op string, children ...any) map[string]any {
		return map[string]any{"op": op, "children": children}
	}
	definition := func(condition map[string]any) map[string]any {
		return map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "include_etf": false, "watch_only": false, "sort": map[string]any{"field": "close"}, "descending": true, "condition": condition}
	}
	run := func(condition map[string]any, more map[string]any) (id, job int64) {
		t.Helper()
		body := map[string]any{"definition": definition(condition), "date": "2026-12-22"}
		for k, v := range more {
			body[k] = v
		}
		out := call("POST", "/screening-runs", body, 202)
		return int64(out["id"].(float64)), int64(out["job_id"].(float64))
	}
	matched := func(id int64) []string {
		t.Helper()
		out := []string{}
		for _, x := range call("GET", "/screening-runs/"+jsonNumber(float64(id))+"/results?status=matched&sort=symbol&direction=asc", nil, 200)["items"].([]any) {
			out = append(out, x.(map[string]any)["symbol"].(string))
		}
		return out
	}

	// What cannot be: no phrase, a stretch of days, live prices, a script that
	// is not here or does not compile, several days, a strategy.
	for _, c := range []struct {
		condition map[string]any
		say       string
	}{
		{text(script, "any"), "至少選擇一個"},
		{text(script, "some", "帶量"), "比對方式"},
		{text("abc", "any", "帶量"), "編號"},
		{text(strings.Repeat("0", 64), "any", "帶量"), "重新選擇"},
		{text(broken, "any", "帶量"), "無法編譯"},
		{map[string]any{"op": "count", "window": 3, "count": 1, "children": []any{text(script, "any", "帶量")}}, "連續"},
		{group("and", text(script, "drawn"), map[string]any{"op": "gt", "left": map[string]any{"field": "intraday_price", "at": "10:00"}, "right": map[string]any{"value": 1}}), "盤中價"},
	} {
		if out := call("POST", "/screening-runs", map[string]any{"definition": definition(c.condition), "date": "2026-12-22"}, 400); !strings.Contains(out["error"].(string), c.say) {
			t.Fatal(c.say, out)
		}
	}
	if out := call("POST", "/screening-runs", map[string]any{"definition": definition(text(script, "drawn")), "recent": 5}, 400); !strings.Contains(out["error"].(string), "一個分析日期") {
		t.Fatal(out)
	}
	strategy := research.DefaultDefinition()
	strategy.Entry = research.Condition{Op: research.PineText, Text: &research.TextRule{Script: script, Match: "drawn"}}
	if err := strategy.Validate(); err == nil || !strings.Contains(err.Error(), "只能用在快速選股") {
		t.Fatal(err)
	}

	// Ten stocks fail the price; the other thirty wait for the script, and the
	// job does not hold the screening worker meanwhile.
	id, job := run(group("and", above(10), text(script, "any", "帶量", "爆量")), nil)
	if state := step(job, id); state != "queued" {
		t.Fatal(state)
	}
	if n, left := f.count(t, `SELECT count(*) FROM screening_results WHERE run_id=$1 AND status='unmatched'`, id), f.count(t, `SELECT count(*) FROM screening_texts WHERE run_id=$1 AND state='queued'`, id); n != 10 || left != 30 {
		t.Fatal(n, left)
	}
	if n := f.count(t, `SELECT count(*) FROM jobs WHERE id=$1 AND done=10 AND total=40 AND message LIKE '%還有 30 檔%' AND next_run>now()`, job); n != 1 {
		t.Fatal("the waiting job")
	}
	calculate()
	if got := runner.take(); len(got) != 30 || got[0] != "9011" {
		t.Fatal(got)
	}
	if state := step(job, id); state != "completed" {
		t.Fatal(state)
	}
	if got := matched(id); !reflect.DeepEqual(got, []string{"9012", "9015"}) {
		t.Fatal(got)
	}
	if n := f.count(t, `SELECT count(*) FROM screening_texts`); n != 0 {
		t.Fatal(n)
	}
	one := call("GET", "/screening-runs/"+jsonNumber(float64(id))+"/results/9012", nil, 200)
	wrote := one["texts"].([]any)[0].(map[string]any)
	if !reflect.DeepEqual(wrote["lines"], []any{"帶量主攻", "第二行"}) || !reflect.DeepEqual(wrote["found"], []any{"帶量"}) || !reflect.DeepEqual(wrote["missing_minutes"], []any{"1"}) {
		t.Fatal(wrote)
	}
	leaf := one["explanation"].(map[string]any)["children"].([]any)[1].(map[string]any)
	if leaf["op"] != "pine_text" || leaf["result"] != true || !reflect.DeepEqual(leaf["found"], []any{"帶量"}) {
		t.Fatal(leaf)
	}
	for symbol, say := range map[string]string{"9016": "停牌", "9017": "除以零"} {
		if one = call("GET", "/screening-runs/"+jsonNumber(float64(id))+"/results/"+symbol, nil, 200); one["status"] != "unknown" || !strings.Contains(strings.Join(texts(one["missing"]), ""), say) {
			t.Fatal(symbol, one["status"], one["missing"])
		}
	}
	if one = call("GET", "/screening-runs/"+jsonNumber(float64(id))+"/results/9005", nil, 200); one["status"] != "unmatched" || strings.Contains(strings.Join(texts(one["missing"]), ""), "腳本") {
		t.Fatal(one["missing"])
	}
	export := call("GET", "/screening-runs/"+jsonNumber(float64(id))+"/export?format=json", nil, 200)
	labels := []string{}
	for _, c := range export["columns"].([]any) {
		labels = append(labels, c.(map[string]any)["label"].(string))
	}
	if !slices.Contains(labels, "符合的腳本文字 · 示範") || !reflect.DeepEqual(export["items"].([]any)[1].(map[string]any)["text_lines_1"], []any{"帶量主攻", "第二行"}) {
		t.Fatal(labels, export["items"])
	}
	seen := call("GET", "/screening-scripts/"+script, nil, 200)
	if first := seen["seen"].([]any)[0].(map[string]any); first["text"] != "帶量主攻" || first["stocks"] != 2.0 || seen["seen_date"] != "2026-12-22" {
		t.Fatal(seen)
	}

	// Another screening of the day with the script takes what is there; what
	// failed is tried again, and a stock whose data has changed is calculated anew.
	f.sql(t, `UPDATE instruments SET name='改名' WHERE symbol='9020'`)
	runner.texts["9020"] = "帶量主攻"
	id, job = run(group("and", above(10), text(script, "none", "過熱"), text(script, "drawn")), nil)
	step(job, id)
	calculate()
	if got := runner.take(); !reflect.DeepEqual(got, []string{"9017", "9020"}) {
		t.Fatal(got)
	}
	if state := step(job, id); state != "completed" || !reflect.DeepEqual(matched(id), []string{"9012", "9015", "9020"}) {
		t.Fatal(state, matched(id))
	}
	// A refinement looks only at the stocks found before.
	parent := id
	id, job = run(group("and", group("and", above(10), text(script, "none", "過熱"), text(script, "drawn")), text(script, "all", "帶量主攻", "第二行")), map[string]any{"parent_run_id": parent})
	step(job, id)
	calculate()
	if state := step(job, id); state != "completed" || !reflect.DeepEqual(matched(id), []string{"9012"}) || len(runner.take()) != 0 {
		t.Fatal(state, matched(id))
	}
	// Another engine calculates for itself.
	engine = "engine-2"
	id, job = run(group("or", above(30), text(script, "any", "帶量主攻")), nil)
	step(job, id)
	calculate()
	if got := runner.take(); len(got) != 30 || slices.Contains(got, "9031") {
		t.Fatal(got)
	}
	if state := step(job, id); state != "completed" || len(matched(id)) != 13 {
		t.Fatal(state, matched(id))
	}

	// A stopped screening's stocks are not calculated; they are once it goes on.
	engine = "engine-3"
	id, job = run(text(script, "drawn"), nil)
	step(job, id)
	f.sql(t, `UPDATE jobs SET state='paused' WHERE id=$1`, job)
	f.sql(t, `UPDATE screening_texts SET wanted_at=now()-interval '1 minute' WHERE run_id=$1`, id)
	if worked, err := scripts.ScreeningsStep(ctx); err != nil || worked || len(runner.take()) != 0 {
		t.Fatal(worked, err)
	}
	f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, job)
	step(job, id)
	calculate()
	if state := step(job, id); state != "completed" || !reflect.DeepEqual(matched(id), []string{"9012", "9015", "9020"}) {
		t.Fatal(state, matched(id))
	}

	// A template of it can start by itself once the day's minutes are settled,
	// and cannot be a strategy's stock pool.
	template := jsonNumber(call("POST", "/screeners", map[string]any{"name": "腳本", "definition": definition(text(script, "any", "帶量"))}, 200)["id"].(float64))
	auto := call("GET", "/screeners/"+template+"/auto", nil, 200)
	sources := auto["sources"].([]any)
	if auto["problem"] != "" || sources[len(sources)-1].(map[string]any)["name"] != "盤中分鐘資料" {
		t.Fatal(auto)
	}
	pooled := research.DefaultDefinition()
	screen := research.DefaultScreen()
	screen.Condition = research.Condition{Op: research.PineText, Text: &research.TextRule{Script: script, Match: "drawn"}}
	pooled.Screen = &research.PoolScreen{ScreenerID: 1, Definition: &screen}
	if err := pooled.Validate(); err == nil || !strings.Contains(err.Error(), "選股池") {
		t.Fatal(err)
	}
}

func texts(v any) []string {
	out := []string{}
	list, _ := v.([]any)
	for _, x := range list {
		out = append(out, x.(string))
	}
	return out
}
