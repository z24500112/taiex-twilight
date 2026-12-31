package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	"twstock/internal/notify"
	"twstock/internal/pinenotify"
)

// 任務完成通知: each finished 快速選股, 策略回測 and Pine 腳本通知 of a member is
// told about once, the way the member chose.
func TestNotifyTasks(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	db := f.app.S.DB
	uid := f.uid
	id := func(sql string, args ...any) int64 {
		t.Helper()
		var v int64
		if err := db.QueryRow(ctx, sql+` RETURNING id`, args...).Scan(&v); err != nil {
			t.Fatal(sql, err)
		}
		return v
	}
	job := func(kind, state string, seconds int) int64 {
		return id(`INSERT INTO jobs(kind,state,params,created_by,created_at,updated_at) VALUES($1,$2,'{}',$3,now()-make_interval(secs=>$4),now())`, kind, state, uid, seconds)
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('9991','示範甲','twse','stock'),('9992','示範乙','twse','stock'),('9993','示範丙','tpex','stock'),('9994','示範丁','tpex','stock'),('9995','示範戊','tpex','stock') ON CONFLICT DO NOTHING`)
	run := func(job int64, name, from string) int64 {
		return id(`INSERT INTO screening_runs(user_id,job_id,requested_date,date,definition,engine_version,revision,completed_at,name,range_start,range_end)
			VALUES($1,$2,'2026-12-22','2026-12-22','{"descending":true}','test',1,now(),$3,NULLIF($4,'')::date,CASE WHEN $4<>'' THEN '2026-12-22'::date END)`, uid, job, name, from)
	}
	told := []notify.Delivery{}
	look := func() []notify.Delivery {
		t.Helper()
		told = told[:0]
		if err := notify.Tasks(ctx, f.app.S, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	one := func(title, body string, ref notify.TaskRef) {
		t.Helper()
		got := look()
		if len(got) != 1 || got[0].Title != title || got[0].Body != body || *got[0].Task != ref || got[0].UserID != uid {
			t.Fatalf("%+v\nwant %s\n%s\n%+v", got, title, body, ref)
		}
		if again := look(); len(again) != 0 {
			t.Fatal("told twice", again)
		}
	}
	if got := look(); len(got) != 0 {
		t.Fatal(got)
	}

	// 快速選股, a day and a range; the best three names.
	day := run(job("screening", "completed", 45), "強股名單", "")
	f.sql(t, `INSERT INTO screening_run_days(run_id,date,universe) VALUES($1,'2026-12-22','[]')`, day)
	f.sql(t, `INSERT INTO screening_results(run_id,symbol,status,sort_value,payload,date) VALUES($1,'9991','matched',1,'{}','2026-12-22'),($1,'9992','matched',9,'{}','2026-12-22'),
		($1,'9993','matched',5,'{}','2026-12-22'),($1,'9994','matched',NULL,'{}','2026-12-22'),($1,'9995','unmatched',99,'{}','2026-12-22')`, day)
	one("快速選股完成：強股名單", "12/22 符合 4 檔（共 5 檔）：9992 示範乙、9993 示範丙、9991 示範甲…，用時 45 秒。", notify.TaskRef{Kind: "screening", Run: day})
	span := run(job("screening", "completed", 250), "", "2026-12-16")
	f.sql(t, `INSERT INTO screening_run_days(run_id,date,universe) VALUES($1,'2026-12-18','[]'),($1,'2026-12-22','[]')`, span)
	f.sql(t, `INSERT INTO screening_results(run_id,symbol,status,sort_value,payload,date) VALUES($1,'9991','matched',1,'{}','2026-12-18'),($1,'9991','matched',1,'{}','2026-12-22'),($1,'9992','unmatched',9,'{}','2026-12-22')`, span)
	one("快速選股完成：未命名的條件", "12/16～12/22 符合 2 檔次、不重複 1 檔（共 2 檔）：9991 示範甲，用時 4 分 10 秒。", notify.TaskRef{Kind: "screening", Run: span})
	nothing := run(job("screening", "completed", 60), "嚴格", "")
	one("快速選股完成：嚴格", "12/22 符合 0 檔（共 0 檔），用時 1 分。", notify.TaskRef{Kind: "screening", Run: nothing})

	// 策略回測: stopped, then run again to its end.
	strategy := id(`INSERT INTO strategies(user_id,name,draft) VALUES($1,'波段','{}')`, uid)
	version := id(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,3,'{}')`, strategy)
	tested := job("backtest", "needs_input", 90)
	backtest := id(`INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version) VALUES($1,$2,$3,'2024-01-02','2026-12-22','test')`, uid, version, tested)
	one("策略回測沒有完成：波段 第 3 版", "執行中斷，原因與重試請看結果頁或「我的任務」，用時 1 分 30 秒。", notify.TaskRef{Kind: "backtest", Run: backtest, Failed: true})
	f.sql(t, `UPDATE backtests SET result='{"performance":{"total_return":0.352,"win_rate":0.6125,"max_drawdown":-0.12,"closed_trades":1200}}' WHERE id=$1`, backtest)
	f.sql(t, `UPDATE jobs SET state='completed_with_errors',updated_at=created_at+interval '200 seconds' WHERE id=$1`, tested)
	one("策略回測完成：波段 第 3 版", "2024/01/02～2026/12/22，總報酬 +35.20%，勝率 61.25%，最大回落 -12.00%，交易 1,200 筆，部分股票缺資料，用時 3 分 20 秒。回測研究，不是投資建議。", notify.TaskRef{Kind: "backtest", Run: backtest})

	// Pine 腳本通知, the evening's and a trial of a few stocks.
	rule := id(`INSERT INTO pine_notify_rules(user_id,name,source,universe) VALUES($1,'墓盤','//@version=6','{}')`, uid)
	pine := func(state string, sample, seconds int) int64 {
		return id(`INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,state,name,source,bars,universe,markers,notify_all,send_mail,send_empty,sample,total,done,hits,errors,created_at,completed_at)
			VALUES($1,$2,'2026-12-22','manual',$3,'墓盤','//@version=6',500,'{}','[]',true,false,true,$4,1995,1995,709,1,now()-make_interval(secs=>$5),now())`, rule, uid, state, sample, seconds)
	}
	evening := pine("completed", 0, 23256)
	one("腳本通知完成：墓盤", "12/22 符合 709 檔（共 1,995 檔），1 檔計算失敗，用時 6 小時 28 分。", notify.TaskRef{Kind: "pine_notify", Run: evening, Rule: rule})
	// Its file: none while no stock is listed, then the workbook of its mail.
	file := func() *notify.Attachment {
		t.Helper()
		f.sql(t, `DELETE FROM notify_tasks WHERE kind='pine_notify' AND task_id=$1`, evening)
		got := look()
		if len(got) != 1 || got[0].File == nil {
			t.Fatalf("%+v", got)
		}
		a, err := got[0].File(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	if a := file(); a != nil {
		t.Fatal("a file of no stock", a.Name)
	}
	f.sql(t, `INSERT INTO pine_notify_results(run_id,symbol,name,market,status,labels,matched,notes,error) VALUES($1,'9991','示範甲','twse','ok','[{"text":"買進"}]',ARRAY['買進'],'{}','')`, evening)
	a := file()
	if a == nil || a.Name != "墓盤_2026-12-22.xlsx" || a.Type != pinenotify.WorkbookType {
		t.Fatalf("%+v", a)
	}
	book, err := excelize.OpenReader(bytes.NewReader(a.Data))
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	listed, err := book.GetRows(book.GetSheetList()[0])
	if err != nil || !strings.Contains(fmt.Sprint(listed), "9991") {
		t.Fatal(listed, err)
	}
	trial := pine("failed", 5, 40)
	one("腳本通知沒有完成：墓盤（試算）", "執行中斷，原因與重試請看結果頁或「我的任務」，用時 40 秒。", notify.TaskRef{Kind: "pine_notify", Run: trial, Rule: rule, Failed: true})
	pine("cancelled", 0, 600)

	// A quick one, and one that ended while the service was down, are not told.
	run(job("screening", "completed", 12), "很快", "")
	f.sql(t, `UPDATE jobs SET updated_at=now()-interval '7 hours' WHERE id=$1`, job("screening", "completed", 60))
	if got := look(); len(got) != 0 {
		t.Fatal(got)
	}

	// The page: what holds before a choice, a choice, and what it changes.
	api := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, "/notify/tasks"+path, body)
		if status != want {
			t.Fatal(status, out)
		}
		return out
	}
	choice := func(kind string) map[string]any {
		return api("GET", "", nil, 200)["tasks"].(map[string]any)[kind].(map[string]any)
	}
	want := func(start, end bool, seconds float64, watch bool, channels ...any) map[string]any {
		return map[string]any{"start": start, "end": end, "min_seconds": seconds, "watch_only": watch, "channels": channels, "flow_measure": "inst", "flow_days": 3.}
	}
	for _, kind := range []string{"screening", "backtest", "pine_notify"} {
		if got := choice(kind); !reflect.DeepEqual(got, want(false, true, 30, false, "browser")) {
			t.Fatal(kind, got)
		}
	}
	if got := choice("disposition"); !reflect.DeepEqual(got, want(false, false, 30, false, "browser")) {
		t.Fatal(got)
	}
	// Before a choice, wherever the member can be reached.
	f.sql(t, `INSERT INTO notify_channels(user_id,kind,via,label,target,hint,fingerprint) VALUES($1,'telegram','site','小明','5551','','a')`, uid)
	if got := choice("screening"); !reflect.DeepEqual(got, want(false, true, 30, false, "telegram")) {
		t.Fatal(got)
	}
	unset := run(job("screening", "completed", 45), "還沒選過", "")
	if got := look(); len(got) != 1 || got[0].Task.Run != unset || !reflect.DeepEqual(got[0].Kinds, []string{"telegram"}) {
		t.Fatalf("%+v", got)
	}
	f.sql(t, `UPDATE notify_channels SET disabled_at=now() WHERE user_id=$1`, uid)
	if got := choice("screening"); !reflect.DeepEqual(got["channels"], []any{"browser"}) {
		t.Fatal(got)
	}
	for _, bad := range []map[string]any{{"start": true, "end": true, "channels": []string{}, "min_seconds": 0}, {"start": true, "end": true, "channels": []string{"line"}, "min_seconds": 0}, {"start": true, "end": true, "channels": []string{"browser"}, "min_seconds": 7}} {
		api("PUT", "/screening", bad, 400)
	}
	api("PUT", "/daily", map[string]any{"start": true, "end": true, "channels": []string{"browser"}, "min_seconds": 0}, 404)
	api("PUT", "/screening", map[string]any{"start": false, "end": true, "channels": []string{"telegram", "browser"}, "min_seconds": 0}, 200)
	api("PUT", "/backtest", map[string]any{"start": true, "end": false, "channels": []string{"discord"}, "min_seconds": 0}, 200)
	if got := choice("screening"); !reflect.DeepEqual(got, want(false, true, 0, false, "browser", "telegram")) {
		t.Fatal(got)
	}
	quick := run(job("screening", "completed", 3), "很快", "")
	got := look()
	if len(got) != 1 || got[0].Task.Run != quick || !reflect.DeepEqual(got[0].Kinds, []string{"browser", "telegram"}) || !strings.HasSuffix(got[0].Body, "用時 3 秒。") {
		t.Fatalf("%+v", got)
	}
	other := id(`INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version) VALUES($1,$2,$3,'2024-01-02','2026-12-22','test')`, uid, version, job("backtest", "completed", 600))
	if got := look(); len(got) != 0 {
		t.Fatal("a kind that is off", other, got)
	}

	// 開始: of the kinds that ask for it, once, when the task is under way.
	begin := func() []notify.Delivery {
		t.Helper()
		told = told[:0]
		if err := notify.Started(ctx, f.app.S, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	started := func(title, body string, ref notify.TaskRef) {
		t.Helper()
		ref.Stage = notify.StageStarted
		if got := begin(); len(got) != 1 || got[0].Title != title || got[0].Body != body || *got[0].Task != ref {
			t.Fatalf("%+v\nwant %s\n%s\n%+v", got, title, body, ref)
		}
		if again := begin(); len(again) != 0 {
			t.Fatal("told twice", again)
		}
	}
	waiting := job("backtest", "queued", 5)
	long := id(`INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version) VALUES($1,$2,$3,'2024-01-02','2026-12-22','test')`, uid, version, waiting)
	run(job("screening", "running", 5), "沒有要開始通知", "")
	if got := begin(); len(got) != 0 {
		t.Fatal("queued, or not asked for", got)
	}
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, waiting)
	started("策略回測開始：波段 第 3 版", "2024/01/02～2026/12/22，完成後的結果在回測紀錄。", notify.TaskRef{Kind: "backtest", Run: long})
	for _, kind := range []string{"screening", "pine_notify"} {
		api("PUT", "/"+kind, map[string]any{"start": true, "end": true, "channels": []string{"browser"}, "min_seconds": 0}, 200)
	}
	week := run(job("screening", "running", 5), "強股名單", "2026-12-17")
	f.sql(t, `INSERT INTO screening_run_days(run_id,date,universe) VALUES($1,'2026-12-17','[{},{}]'),($1,'2026-12-18','[{},{},{}]'),($1,'2026-12-21','[{}]'),($1,'2026-12-22','[{}]')`, week)
	started("快速選股開始：強股名單", "12/17～12/22（4 個交易日），共 3 檔。", notify.TaskRef{Kind: "screening", Run: week})
	tonight := pine("running", 0, 60)
	started("腳本通知開始：墓盤", "12/22，共 1,995 檔。", notify.TaskRef{Kind: "pine_notify", Run: tonight, Rule: rule})

	// 通知歷史 has them, unread, with where each leads.
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/notify/deliveries", nil)
	items, _ := out["items"].([]any)
	if status != 200 || len(items) != 14 || out["today"] != 14. || out["unread"] != 14. {
		t.Fatal(status, len(items), out["today"], out["unread"])
	}
	if task := items[0].(map[string]any)["task"].(map[string]any); task["kind"] != "pine_notify" || task["run"] != float64(tonight) || task["stage"] != "started" {
		t.Fatal(task)
	}
}
