package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/pinenotify"
	"twstock/internal/pinescreen"
	"twstock/internal/research"
)

const pineNotifyScript = `//@version=6
indicator("收紅通知", overlay=true)
if close > open
    label.new(bar_index, high, "收紅\n" + (close > close[1] ? "續漲" : "回跌"), tooltip="收盤高於開盤")
plotshape(close < open, "黑K", shape.triangledown, text="收黑")`

// Two stocks with prices from December to 2 March: 2330 closes above its
// open every day, 2317 below.
func pineNotifyMarket(t *testing.T, f *recoveryFixture) {
	t.Helper()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,industry,listed_on) VALUES
			('2330','台積電','twse','stock','半導體業','2000-01-01'),('2317','鴻海','twse','stock','其他電子業','2000-01-01');
		INSERT INTO calendar(market,date,is_open,source)
		SELECT 'all',d::date,extract(isodow FROM d)<6,'fixture'
		FROM generate_series('2025-12-01'::date, '2026-03-31'::date, interval '1 day') d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT s,date,100+n,103+n,99+n,CASE WHEN s='2330' THEN 102+n ELSE 99+n END,1000*n,(102+n)*1000*n,1,'twse','fixture',1
		FROM (SELECT date,row_number() OVER(ORDER BY date) n FROM calendar
			WHERE is_open AND date BETWEEN '2025-12-01' AND '2026-03-02') days, (VALUES('2330'),('2317')) symbols(s);`)
}

// pineNotifyHost stands in for the Pine engine where a test is about the routes.
type pineNotifyHost struct {
	analysis pinescreen.Analysis
	results  map[string]pinescreen.Result
	ran      []string
}

func (h *pineNotifyHost) Run(_ context.Context, job pinescreen.Job, _ pinescreen.Reader) (pinescreen.Result, error) {
	h.ran = append(h.ran, job.Symbol)
	return h.results[job.Symbol], nil
}
func (h *pineNotifyHost) Analyze(context.Context, string, pinescreen.Reader) (pinescreen.Analysis, error) {
	return h.analysis, nil
}
func (h *pineNotifyHost) Runtime() string { return "fixture-runtime" }

func TestPineNotifyRulesAndRuns(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	pineNotifyMarket(t, f)
	ctx := context.Background()
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	bar := time.Date(2026, 3, 2, 1, 0, 0, 0, time.UTC).UnixMilli()
	host := &pineNotifyHost{
		analysis: pinescreen.Analysis{Title: "收紅通知", Sinks: 2, Candidates: []pinescreen.Candidate{{Text: "收紅", Kinds: []string{"label"}, Lines: []int{4}}, {Text: "收黑", Kinds: []string{"shape"}, Lines: []int{5}}}},
		results: map[string]pinescreen.Result{
			"2330": {Time: bar, Labels: []pinescreen.Label{{Text: "收紅\n量增", Tooltip: "收盤高於開盤"}}},
			"2317": {Time: bar, Labels: []pinescreen.Label{{Text: "收黑"}}, Requests: []pinescreen.Request{{Symbol: "TWSE:2317", Timeframe: "5", Rows: 0}}},
		}}
	worker := &pinenotify.Worker{S: f.app.S, Batch: []pinenotify.Runner{host}, Quick: host, Read: f.app.PineScreenReader(), Mail: f.app.PineNotifyMailer()}
	step := func(name string, step func(context.Context) (bool, error)) {
		t.Helper()
		if worked, err := step(ctx); !worked || err != nil {
			t.Fatalf("%s: %v %v", name, worked, err)
		}
	}

	list := call("GET", "/pine-notify/rules", nil, 200)
	if len(list["items"].([]any)) != 0 || list["date"] != "2026-03-02" || list["email"].(map[string]any)["verified"] != true ||
		list["service"].(map[string]any)["alive"] != false || list["limits"].(map[string]any)["enabled"] != float64(pinenotify.MaxEnabled) {
		t.Fatal(list)
	}
	scope := map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "include_etf": false, "watch_only": false}
	rule := func(change map[string]any) map[string]any {
		body := map[string]any{"name": "收紅", "source": pineNotifyScript, "bars": 500, "universe": scope, "markers": []string{}, "notify_all": false,
			"trigger_mode": "prices", "send_empty": true, "enabled": false}
		for key, value := range change {
			body[key] = value
		}
		return body
	}
	for name, bad := range map[string]map[string]any{
		"a v5 script":        rule(map[string]any{"source": "//@version=5\nindicator(\"x\")"}),
		"a strategy":         rule(map[string]any{"source": "//@version=6\nstrategy(\"x\")"}),
		"no name":            rule(map[string]any{"name": "  "}),
		"a two-line name":    rule(map[string]any{"name": "收紅\n收黑"}),
		"no market":          rule(map[string]any{"universe": map[string]any{"markets": []string{}, "symbols": []string{}}}),
		"too few bars":       rule(map[string]any{"bars": 50}),
		"no timing":          rule(map[string]any{"trigger_mode": "noon"}),
		"on without phrases": rule(map[string]any{"enabled": true}),
		"a two-line phrase":  rule(map[string]any{"markers": []string{"收紅\n量增"}}),
	} {
		if status, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/pine-notify/rules", bad); status != 400 {
			t.Fatalf("%s: %d %v", name, status, out)
		}
	}
	created := call("POST", "/pine-notify/rules", rule(nil), 201)
	id := int64(created["id"].(float64))
	if created["analysis_state"] != "pending" || created["source"] != pineNotifyScript || created["enabled"] != false || created["armed_at"] != nil || created["last_run"] != nil {
		t.Fatal(created)
	}
	path := fmt.Sprintf("/pine-notify/rules/%d", id)
	// The worker reads the script's texts; the page then shows them to tick.
	step("analysis", worker.QuickStep)
	read := call("GET", path, nil, 200)
	candidates := read["analysis"].(map[string]any)["candidates"].([]any)
	if read["analysis_state"] != "done" || len(candidates) != 2 || candidates[0].(map[string]any)["text"] != "收紅" {
		t.Fatal(read)
	}
	// Switched on: it waits for the next day to complete.
	enabled := call("PUT", path, rule(map[string]any{"markers": []string{" 收紅 ", "收黑", "收紅"}, "enabled": true}), 200)
	if enabled["enabled"] != true || enabled["armed_at"] == nil || enabled["analysis_state"] != "done" || len(enabled["markers"].([]any)) != 2 {
		t.Fatal(enabled)
	}
	armed := enabled["armed_at"]
	// Saved again while on: it keeps waiting from when it was switched on.
	if again := call("PUT", path, rule(map[string]any{"markers": []string{"收紅", "收黑"}, "enabled": true, "name": "收紅收黑"}), 200); again["armed_at"] != armed || again["name"] != "收紅收黑" {
		t.Fatal(again)
	}
	// An edited script is read again, and its old texts are not shown meanwhile.
	edited := call("PUT", path, rule(map[string]any{"markers": []string{"收紅", "收黑"}, "enabled": true, "source": pineNotifyScript + "\n// 修改"}), 200)
	if edited["analysis_state"] != "pending" || edited["analysis"] != nil || edited["enabled"] != true {
		t.Fatal(edited)
	}
	step("analysis of the edit", worker.QuickStep)
	call("PUT", path, rule(map[string]any{"markers": []string{"收紅", "收黑"}, "enabled": true}), 200)
	step("analysis of the original", worker.QuickStep)
	// Switched off and on: it waits anew.
	if off := call("PUT", path, rule(map[string]any{"markers": []string{"收紅", "收黑"}}), 200); off["armed_at"] != nil {
		t.Fatal(off)
	}
	call("PUT", path, rule(map[string]any{"markers": []string{"收紅", "收黑"}, "enabled": true}), 200)

	// A member has a few notifications on at a time, and needs a verified address.
	for i := 1; i < pinenotify.MaxEnabled; i++ {
		call("POST", "/pine-notify/rules", rule(map[string]any{"name": fmt.Sprintf("第 %d 個", i+1), "notify_all": true, "enabled": true}), 201)
	}
	extra := call("POST", "/pine-notify/rules", rule(map[string]any{"name": "多的", "notify_all": true}), 201)
	extraPath := fmt.Sprintf("/pine-notify/rules/%.0f", extra["id"])
	call("PUT", extraPath, rule(map[string]any{"name": "多的", "notify_all": true, "enabled": true}), 409)
	f.sql(t, `DELETE FROM pine_notify_rules WHERE user_id=$1 AND id NOT IN ($2,$3)`, f.uid, id, int64(extra["id"].(float64)))
	f.sql(t, `UPDATE users SET email_verified_at=NULL WHERE id=$1`, f.uid)
	call("PUT", extraPath, rule(map[string]any{"name": "多的", "notify_all": true, "enabled": true}), 409)
	call("POST", path+"/runs", map[string]any{"mail": true, "sample": 0}, 409)
	f.sql(t, `UPDATE users SET email_verified_at=now() WHERE id=$1`, f.uid)
	// A script that does not compile is not switched on.
	f.sql(t, `UPDATE pine_notify_rules SET analysis_state='failed' WHERE id=$1`, int64(extra["id"].(float64)))
	call("PUT", extraPath, rule(map[string]any{"name": "多的", "notify_all": true, "enabled": true}), 409)
	// A script from the library must be the member's own.
	call("POST", "/pine-notify/rules", rule(map[string]any{"script_id": 999}), 404)

	counted := call("POST", "/pine-notify/universe", map[string]any{"universe": map[string]any{"markets": []string{"twse"}, "symbols": []string{"2330", "9999"}}}, 200)
	if counted["total"] != 1. || counted["date"] != "2026-03-02" || len(counted["unknown"].([]any)) != 1 {
		t.Fatal(counted)
	}

	// A trial of the first stock, calculated by the quick runner without mail.
	trial := call("POST", path+"/runs", map[string]any{"mail": false, "sample": 1}, 202)
	call("POST", path+"/runs", map[string]any{"mail": false, "sample": 1}, 409)
	call("POST", path+"/runs", map[string]any{"mail": false, "sample": 99}, 400)
	step("trial", worker.QuickStep)
	shown := call("GET", fmt.Sprintf("/pine-notify/runs/%.0f", trial["id"]), nil, 200)
	if run := shown["run"].(map[string]any); run["state"] != "completed" || run["total"] != 1. || run["sample"] != 1. || run["mail_state"] != "skipped" || run["trading_date"] != "2026-03-02" {
		t.Fatal(run)
	}
	call("POST", fmt.Sprintf("/pine-notify/runs/%.0f/mail", trial["id"]), nil, 409)

	// The whole scope, mailed afterwards on request.
	whole := call("POST", path+"/runs", map[string]any{"mail": false, "sample": 0}, 202)
	runPath := fmt.Sprintf("/pine-notify/runs/%.0f", whole["id"])
	call("GET", runPath+"/export", nil, 409)
	step("scope", worker.BatchStep)
	shown = call("GET", runPath, nil, 200)
	listed := shown["listed"].([]any)
	if len(listed) != 2 || listed[0].(map[string]any)["symbol"] != "2317" || listed[0].(map[string]any)["matched"].([]any)[0] != "收黑" ||
		listed[1].(map[string]any)["name"] != "台積電" || listed[1].(map[string]any)["close"] == nil || listed[1].(map[string]any)["industry"] != "半導體業" {
		t.Fatal(listed)
	}
	if careful := shown["careful"].([]any); len(careful) != 1 || careful[0].(map[string]any)["symbol"] != "2317" || careful[0].(map[string]any)["missing_minutes"].([]any)[0] != "5" {
		t.Fatal(careful)
	}
	// Every phrase drawn that day, with how many stocks showed it.
	phrases := []string{}
	for _, phrase := range shown["phrases"].([]any) {
		phrases = append(phrases, fmt.Sprintf("%s×%.0f", phrase.(map[string]any)["text"], phrase.(map[string]any)["stocks"]))
	}
	if !slices.Equal(phrases, []string{"收紅×1", "收黑×1", "量增×1"}) || shown["summary"].(map[string]any)["listed"] != 2. || shown["summary"].(map[string]any)["missing_minutes"] != 1. {
		t.Fatal(phrases, shown["summary"])
	}
	request := func(path string) (int, string, []byte) {
		t.Helper()
		resp, err := f.client.client.Get(f.srv.URL + "/api/v1" + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header.Get("Content-Disposition"), data
	}
	status, disposition, data := request(runPath + "/export")
	if status != 200 || disposition != fmt.Sprintf(`attachment; filename="pine-notify-20260302-%d.xlsx"`, id) {
		t.Fatal(status, disposition)
	}
	book, err := excelize.OpenReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	sheet, _ := book.GetRows("通知清單")
	book.Close()
	if len(sheet) != 3 || sheet[2][0] != "2330" || sheet[2][8] != "收紅" {
		t.Fatal(sheet)
	}
	if len(f.messages) != 0 {
		t.Fatal("mailed a run made without mail")
	}
	call("POST", runPath+"/mail", nil, 202)
	call("POST", runPath+"/mail", nil, 409)
	step("mail", worker.MailStep)
	if len(f.messages) != 1 || f.messages[0].To != "recovery@example.com" || f.messages[0].Subject != "暮盤｜Pine 腳本通知｜收紅｜2026-03-02：2 檔符合" ||
		len(f.messages[0].Attachments) != 1 || !strings.Contains(f.messages[0].Text, "範圍 2 檔，2 檔符合。\n出現最多的標記文字：收黑 1 檔、收紅 1 檔。") ||
		strings.Contains(f.messages[0].Text, "台積電") {
		t.Fatalf("%+v", f.messages)
	}
	if sent := call("GET", runPath, nil, 200)["run"].(map[string]any); sent["mail_state"] != "sent" || sent["mailed_to"] != "recovery@example.com" {
		t.Fatal(sent)
	}
	runs := call("GET", path+"/runs", nil, 200)["items"].([]any)
	if len(runs) != 2 || runs[0].(map[string]any)["sample"] != 0. || call("GET", path, nil, 200)["last_run"].(map[string]any)["id"] != whole["id"] {
		t.Fatal(runs)
	}

	// Cancelled while it waits.
	waiting := call("POST", path+"/runs", map[string]any{"mail": false, "sample": 0}, 202)
	call("POST", fmt.Sprintf("/pine-notify/runs/%.0f/cancel", waiting["id"]), nil, 200)
	call("POST", fmt.Sprintf("/pine-notify/runs/%.0f/cancel", waiting["id"]), nil, 409)
	if worked, _ := worker.BatchStep(ctx); worked {
		t.Fatal("a cancelled run was calculated")
	}

	// Another member's notifications and runs are not there.
	f.sql(t, `INSERT INTO users(username,display_name,password_hash,status) VALUES('other','另一會員',' ','active')`)
	f.sql(t, `INSERT INTO pine_notify_rules(user_id,name,source,universe) SELECT id,'別人的',$1,'{"markets":["twse"],"symbols":[]}' FROM users WHERE username='other'`, pineNotifyScript)
	f.sql(t, `INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,state,name,source,bars,universe,markers,notify_all,send_mail,send_empty)
		SELECT id,user_id,'2026-03-02','manual','completed',name,source,bars,universe,markers,false,false,true FROM pine_notify_rules WHERE name='別人的'`)
	var theirs, theirRun int64
	f.app.S.DB.QueryRow(ctx, `SELECT r.id,x.id FROM pine_notify_rules r JOIN pine_notify_runs x ON x.rule_id=r.id WHERE r.name='別人的'`).Scan(&theirs, &theirRun)
	for _, probe := range [][2]string{{"GET", fmt.Sprintf("/pine-notify/rules/%d", theirs)}, {"DELETE", fmt.Sprintf("/pine-notify/rules/%d", theirs)},
		{"POST", fmt.Sprintf("/pine-notify/rules/%d/analyze", theirs)}} {
		call(probe[0], probe[1], nil, 404)
	}
	// The administrator reads another member's run and its workbook from the
	// data center (user, 2026-12-21), with whose it is; a member does not.
	if run := call("GET", fmt.Sprintf("/pine-notify/runs/%d", theirRun), nil, 200)["run"].(map[string]any); run["mine"] != false || run["owner"] != "另一會員" {
		t.Fatal(run)
	}
	if status, _, _ := request(fmt.Sprintf("/pine-notify/runs/%d/export", theirRun)); status != 200 {
		t.Fatal("administrator download", status)
	}
	call("POST", fmt.Sprintf("/pine-notify/runs/%d/mail", theirRun), nil, 409)
	f.sql(t, `UPDATE users SET role='member' WHERE username='recovery_admin'`)
	call("GET", fmt.Sprintf("/pine-notify/runs/%d", theirRun), nil, 404)
	if status, _, _ := request(fmt.Sprintf("/pine-notify/runs/%d/export", theirRun)); status != 404 {
		t.Fatal("member download", status)
	}
	f.sql(t, `UPDATE users SET role='admin' WHERE username='recovery_admin'`)
	call("PUT", fmt.Sprintf("/pine-notify/rules/%d", theirs), rule(nil), 404)
	call("POST", fmt.Sprintf("/pine-notify/rules/%d/runs", theirs), map[string]any{"mail": false, "sample": 1}, 404)
	if items := call("GET", fmt.Sprintf("/pine-notify/rules/%d/runs", theirs), nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	call("POST", fmt.Sprintf("/pine-notify/runs/%d/cancel", theirRun), nil, 409)

	// The data center's 使用者任務 lists the runs beside screenings and
	// backtests (user, 2026-12-19): the administrator sees every member's and
	// opens any of them (2026-12-21); the system's jobs do not hold them.
	tasks := call("GET", "/jobs?scope=user&kind=pine_notify&page_size=100", nil, 200)["items"].([]any)
	mine, others := 0, 0
	for _, item := range tasks {
		task := item.(map[string]any)
		subject, _ := task["subject"].(map[string]any)
		switch {
		case task["kind"] != "pine_notify" || subject == nil || task["total"] == nil:
			t.Fatal(task)
		case task["mine"] == true:
			mine++
		case task["creator"] == "另一會員" && subject["name"] == "別人的" && subject["date"] == "2026-03-02":
			others++
		default:
			t.Fatal(task)
		}
	}
	if all := f.count(t, `SELECT count(*) FROM pine_notify_runs`); mine == 0 || others != 1 || fmt.Sprint(all) != fmt.Sprint(len(tasks)) {
		t.Fatal(all, tasks)
	}
	if items := call("GET", "/jobs?scope=system&kind=pine_notify", nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	if items := call("GET", fmt.Sprintf("/jobs?q=%d&kind=pine_notify", theirRun), nil, 200)["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != float64(theirRun) {
		t.Fatal(items)
	}
	for _, item := range call("GET", "/jobs?scope=user&state=completed&page_size=100", nil, 200)["items"].([]any) {
		if task := item.(map[string]any); task["state"] != "completed" {
			t.Fatal(task)
		}
	}

	// Read again on request; the worker's heartbeat shows on the page.
	if again := call("POST", path+"/analyze", nil, 202); again["analysis_state"] != "pending" {
		t.Fatal(again)
	}
	if err = worker.Beat(ctx); err != nil {
		t.Fatal(err)
	}
	if service := call("GET", "/pine-notify/rules", nil, 200)["service"].(map[string]any); service["alive"] != true || service["engine"] != true {
		t.Fatal(service)
	}
	call("DELETE", path, nil, 200)
	call("GET", path, nil, 404)
	if f.count(t, `SELECT count(*) FROM pine_notify_runs WHERE rule_id=$1`, id) != 0 {
		t.Fatal("a deleted notification kept its runs")
	}
}

// A notification end to end with the real Pine engine: the script's texts
// are read from its syntax tree, each stock is calculated in Node with the
// stock page's worker and data reads, and the workbook is mailed.
func TestPineNotifyRunWithThePineEngine(t *testing.T) {
	dist := os.Getenv("PINE_SCREEN_DIST")
	if dist == "" || os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set PINE_SCREEN_DIST (pine-runtime.js, pine-screen-host.cjs and pine-markers-addon.js) and TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	pineNotifyMarket(t, f)
	ctx := context.Background()
	host := func() *pinescreen.Host {
		return &pinescreen.Host{Node: "node", Script: filepath.Join(dist, "pine-screen-host.cjs"), Args: pinenotify.NodeArgs(ctx, "node", dist)}
	}
	first, second, quick := host(), host(), host()
	defer first.Close()
	defer second.Close()
	defer quick.Close()
	worker := &pinenotify.Worker{S: f.app.S, Batch: []pinenotify.Runner{first, second}, Quick: quick, Read: f.app.PineScreenReader(), Mail: f.app.PineNotifyMailer(), Engines: pinenotify.EnginesIn(f.app.S, dist)}
	status, created := otpHTTP(t, f.client, f.srv.URL, "POST", "/pine-notify/rules", map[string]any{"name": "收紅收黑", "source": pineNotifyScript, "bars": 500,
		"universe": map[string]any{"markets": []string{"twse"}, "symbols": []string{"2330", "2317", "9999"}}, "markers": []string{"收紅", "收黑"},
		"notify_all": false, "trigger_mode": "prices", "send_empty": true, "enabled": false})
	if status != 201 {
		t.Fatal(status, created)
	}
	path := fmt.Sprintf("/pine-notify/rules/%.0f", created["id"])
	if worked, err := worker.QuickStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	_, read := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
	texts := []string{}
	for _, candidate := range read["analysis"].(map[string]any)["candidates"].([]any) {
		c := candidate.(map[string]any)
		texts = append(texts, fmt.Sprintf("%s %v %v", c["text"], c["kinds"], c["lines"]))
	}
	if read["analysis_state"] != "done" || !slices.Equal(texts, []string{"回跌 [label] [4]", "收紅 [label] [4]", "續漲 [label] [4]", "收黑 [shape] [5]"}) ||
		read["analysis"].(map[string]any)["title"] != "收紅通知" || read["analysis"].(map[string]any)["sinks"] != 2. {
		t.Fatal(read["analysis_state"], texts, read["analysis"])
	}
	status, started := otpHTTP(t, f.client, f.srv.URL, "POST", path+"/runs", map[string]any{"mail": true, "sample": 0})
	if status != 202 {
		t.Fatal(status, started)
	}
	if worked, err := worker.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	_, shown := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/pine-notify/runs/%.0f", started["id"]), nil)
	run := shown["run"].(map[string]any)
	if run["state"] != "completed" || run["total"] != 3. || run["done"] != 3. || run["hits"] != 2. || run["errors"] != 1. || run["runtime"] != first.Runtime() && run["runtime"] != second.Runtime() || run["runtime"] == "" {
		t.Fatal(run)
	}
	by := map[string]map[string]any{}
	for _, item := range shown["listed"].([]any) {
		by[item.(map[string]any)["symbol"].(string)] = item.(map[string]any)
	}
	// 2330 closed above its open and above the day before; 2317 closed below its open.
	up, down := by["2330"], by["2317"]
	if len(by) != 2 || up["matched"].([]any)[0] != "收紅" || up["texts"].([]any)[0].(map[string]any)["text"] != "收紅\n續漲" ||
		up["texts"].([]any)[0].(map[string]any)["tooltip"] != "收盤高於開盤" || down["matched"].([]any)[0] != "收黑" || down["texts"].([]any)[0].(map[string]any)["text"] != "收黑" {
		t.Fatal(shown["listed"])
	}
	if careful := shown["careful"].([]any); len(careful) != 1 || careful[0].(map[string]any)["symbol"] != "9999" || careful[0].(map[string]any)["error"] != "查無此股票" {
		t.Fatal(careful)
	}
	if worked, err := worker.MailStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if len(f.messages) != 1 || len(f.messages[0].Attachments) != 1 || !strings.Contains(f.messages[0].Subject, "2026-03-02：2 檔符合") {
		t.Fatalf("%+v", f.messages)
	}
	book, err := excelize.OpenReader(bytes.NewReader(f.messages[0].Attachments[0].Data))
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	sheet, _ := book.GetRows("通知清單")
	if len(sheet) != 3 || sheet[1][0] != "2317" || sheet[1][10] != "✓" || sheet[2][0] != "2330" || sheet[2][9] != "✓" || !strings.HasPrefix(sheet[2][11], "收紅") {
		t.Fatal(sheet)
	}

	// A 快速選股 with the script takes what the notification calculated.
	kept := f.count(t, `SELECT count(*) FROM pine_text_results WHERE status='ok'`)
	_, script := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-scripts", map[string]any{"source": pineNotifyScript})
	if kept != 2 || len(script["seen"].([]any)) != 3 {
		t.Fatal(kept, script)
	}
	if worked, err := worker.QuickStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	status, begun := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-runs", map[string]any{"definition": map[string]any{"markets": []string{"twse"}, "symbols": []string{"2330", "2317"},
		"include_etf": false, "watch_only": false, "sort": map[string]any{"field": "close"}, "descending": true,
		"condition": map[string]any{"op": "pine_text", "text": map[string]any{"script": script["script"], "name": "收紅通知", "match": "any", "phrases": []string{"收紅"}}}}})
	if status != 202 {
		t.Fatal(status, begun)
	}
	screen := func() {
		t.Helper()
		f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, int64(begun["job_id"].(float64)))
		if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, int64(begun["job_id"].(float64)), int64(begun["id"].(float64))); err != nil {
			t.Fatal(err)
		}
	}
	screen()
	for range 300 {
		if _, err := worker.ScreeningsStep(ctx); err != nil {
			t.Fatal(err)
		}
		if f.count(t, `SELECT count(*) FROM screening_texts WHERE state<>'done'`) == 0 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	screen()
	if n := f.count(t, `SELECT count(*) FROM screening_results r JOIN pine_text_results k ON k.symbol=r.symbol AND k.date=r.date WHERE r.run_id=$1
		AND (r.payload#>>'{texts,0,at}')::timestamptz=k.at AND r.status=CASE r.symbol WHEN '2330' THEN 'matched' ELSE 'unmatched' END`, int64(begun["id"].(float64))); n != 2 {
		t.Fatal("not what the notification calculated: ", n)
	}
}
