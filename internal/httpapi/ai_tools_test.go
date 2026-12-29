package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"

	"twstock/internal/research"
)

// A member's AI does what the member would on the pages: finds a stock, makes
// a screening and runs it, makes a strategy of it, publishes and backtests it;
// and what it reads is what the pages show.
func TestAITools(t *testing.T) {
	f := aiSetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on,industry) VALUES('1101','低價驗收','twse','stock','1962-02-09','水泥工業'),('2330','高價驗收','twse','stock','1994-09-05','半導體業'),('2331','高價二號','twse','stock','1994-09-05','半導體業');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,0,'twse','test',1
		FROM instruments i CROSS JOIN calendar c CROSS JOIN LATERAL (SELECT CASE i.symbol WHEN '1101' THEN 50 ELSE 200 END::numeric v) x WHERE c.is_open;
		INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) SELECT symbol,date,3000000,1000000,0,500000,0,0,'test',1 FROM prices;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-05-01','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330','2331']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": true}, 200)
	amy, amyID := f.member("amy")
	bob, _ := f.member("bob")
	s := f.open(f.connect(amy, "run", "manage")["access_token"].(string))
	other := f.open(f.connect(bob, "run", "manage")["access_token"].(string))
	look := f.open(f.connect(amy)["access_token"].(string))
	refused := func(text string, failed bool) func(string) {
		return func(want string) {
			t.Helper()
			if !failed || !strings.Contains(text, want) {
				t.Fatalf("%q is not in %v %s", want, failed, text)
			}
		}
	}

	// Looking.
	table := func(v any) (rows []map[string]any) {
		m := v.(map[string]any)
		for _, row := range m["資料"].([]any) {
			line := map[string]any{}
			for i, name := range m["欄位"].([]any) {
				line[name.(string)] = row.([]any)[i]
			}
			rows = append(rows, line)
		}
		return rows
	}
	if got := f.answer(look, "find_stock", map[string]any{"query": "高價"}); got["總數"] != 2.0 || table(got["股票"])[0]["收盤價"] != 200.0 {
		t.Fatal(got)
	}
	refused(f.use(look, "stock_overview", map[string]any{"symbol": "高價"}))("有好幾檔")
	refused(f.use(look, "stock_overview", map[string]any{"symbol": "沒有這檔"}))("找不到")
	refused(f.use(look, "stock_overview", map[string]any{}))("缺少參數 symbol")
	refused(f.use(look, "stock_overview", map[string]any{"symbol": "2330", "extra": 1}))("沒有參數 extra")
	refused(f.use(look, "stock_chips", map[string]any{"symbol": "2330", "view": "別的"}))("只能是")
	if got := f.answer(look, "stock_overview", map[string]any{"symbol": "高價驗收"}); got["代號"] != "2330" || got["行情"].(map[string]any)["成交張數"] != 10000.0 || got["行情"].(map[string]any)["收盤價"] != 200.0 {
		t.Fatal(got)
	}
	prices := f.answer(look, "stock_prices", map[string]any{"symbol": "2330", "start": "2026-10-01", "end": "2026-10-30"})
	page := f.call(amy, "GET", "/prices/2330?start=2026-10-01&end=2026-10-30", nil, 200)["items"].([]any)
	days := table(prices["K線"])
	if len(days) != len(page) || days[0]["日期"] != page[len(page)-1].(map[string]any)["date"] || days[0]["外資張"] != 2000.0 || days[0]["投信張"] != -500.0 || days[0]["主力張"] != nil {
		t.Fatal(len(days), len(page), days[0])
	}
	if weeks := table(f.answer(look, "stock_prices", map[string]any{"symbol": "2330", "start": "2026-10-05", "end": "2026-10-16", "unit": "週"})["K線"]); len(weeks) != 2 || weeks[0]["成交張"] != 50000.0 || weeks[0]["外資張"] != 10000.0 || weeks[0]["天數"] != 5.0 {
		t.Fatal(weeks)
	}

	// 查詢 alone does nothing else, and says where to allow it.
	refused(f.use(look, "save_screener", map[string]any{"name": "x"}))("沒有這項權限")

	// A screening.
	condition := map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 60}}
	refused(f.use(s, "save_screener", map[string]any{"name": "高價", "condition": map[string]any{"op": "gt", "left": map[string]any{"field": "closing"}, "right": map[string]any{"value": 60}}}))("沒有這些欄位：closing")
	refused(f.use(s, "save_screener", map[string]any{"name": "高價"}))("缺少 condition")
	refused(f.use(s, "save_screener", map[string]any{"name": "高價", "condition": map[string]any{"op": "bigger"}}))("未知條件運算")
	saved := f.answer(s, "save_screener", map[string]any{"name": "高價", "condition": condition, "markets": []string{"twse"}, "sort_field": "volume_lots"})
	mine := f.answer(s, "my_items", map[string]any{"kind": "選股範本", "id": saved["範本編號"]})
	content := mine["內容"].(map[string]any)
	if content["condition"].(map[string]any)["op"] != "and" || content["sort"].(map[string]any)["field"] != "volume_lots" || content["descending"] != true || mine["欄位說明"].(map[string]any)["close"] == nil {
		t.Fatal(mine)
	}
	// Changed in part, the rest stays. Some models send the condition as text.
	b, _ := json.Marshal(condition)
	f.answer(s, "save_screener", map[string]any{"id": saved["範本編號"], "condition": string(b), "ascending": true})
	if got := f.answer(s, "my_items", map[string]any{"kind": "選股範本", "id": saved["範本編號"]}); got["名稱"] != "高價" || got["內容"].(map[string]any)["sort"].(map[string]any)["field"] != "volume_lots" || got["內容"].(map[string]any)["descending"] == true {
		t.Fatal(got)
	}
	refused(f.use(other, "my_items", map[string]any{"kind": "選股範本", "id": saved["範本編號"]}))("找不到")
	refused(f.use(other, "run_screening", map[string]any{"screener": saved["範本編號"]}))("找不到")
	refused(f.use(other, "delete_item", map[string]any{"kind": "選股範本", "id": saved["範本編號"]}))("找不到")

	run := f.answer(s, "run_screening", map[string]any{"screener": saved["範本編號"], "date": "2026-10-30"})
	if again := f.answer(s, "run_screening", map[string]any{"screener": saved["範本編號"], "date": "2026-10-30"}); again["執行編號"] != run["執行編號"] {
		t.Fatal("queued twice", again)
	}
	f.answer(s, "run_screening", map[string]any{"condition": map[string]any{"op": "lt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 60}}, "date": "2026-10-30"})
	refused(f.use(s, "run_screening", map[string]any{"condition": condition, "date": "2026-10-29"}))("已經有 2 個選股")
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, run["任務編號"])
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, int64(run["任務編號"].(float64)), int64(run["執行編號"].(float64))); err != nil {
		t.Fatal(err)
	}
	result := f.answer(s, "screening_result", map[string]any{"id": run["執行編號"]})
	if rows := table(result["股票"]); len(rows) != 2 || rows[0]["收盤"] != 200.0 || rows[0]["close"] != 200.0 || result["檔數"].(map[string]any)["符合"] != 2.0 || result["檔數"].(map[string]any)["不符合"] != 1.0 || result["狀態"] != "已完成" {
		t.Fatal(result)
	}
	if got := f.answer(s, "screening_result", map[string]any{"id": run["執行編號"], "symbol": "1101"}); got["結果"] != "不符合" || got["判斷過程"].(map[string]any)["成立"] != false {
		t.Fatal(got)
	}
	refused(f.use(other, "screening_result", map[string]any{"id": run["執行編號"]}))("找不到")

	// Into the watchlist, and out of it.
	group := f.answer(s, "watchlist", map[string]any{"action": "建立群組", "name": "觀察", "symbols": []string{"1101"}})["群組編號"]
	f.answer(s, "watchlist", map[string]any{"action": "加入選股結果", "run": run["執行編號"], "group": group})
	if n := f.count(t, `SELECT count(*) FROM watchlist_group_members WHERE user_id=$1 AND group_id=$2`, amyID, group); n != 3 {
		t.Fatal(n)
	}
	if got := f.answer(s, "watchlist", map[string]any{"action": "移出", "group": group, "symbols": []string{"1101", "9999"}}); len(got["完成"].([]any)) < 1 {
		t.Fatal(got)
	}
	if n := f.count(t, `SELECT count(*) FROM watchlist_group_members WHERE user_id=$1 AND symbol='1101'`, amyID); n != 0 {
		t.Fatal(n)
	}

	// A strategy on it, published and backtested.
	refused(f.use(s, "save_strategy", map[string]any{"name": "驗收策略", "settings": map[string]any{"hold_days": 4}}))("至少要有 entry")
	refused(f.use(s, "save_strategy", map[string]any{"name": "驗收策略", "settings": map[string]any{"entry": condition, "leverage": 2}}))("沒有這個設定：leverage")
	strategy := f.answer(s, "save_strategy", map[string]any{"name": "驗收策略", "publish": true, "settings": map[string]any{"entry": condition, "exit": map[string]any{"op": "lt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 1}},
		"hold_days": 4, "max_positions": 2, "allocation": 0.4, "markets": []string{"twse"}, "screen": map[string]any{"screener_id": saved["範本編號"]}}})
	if strategy["版本"] != 1.0 {
		t.Fatal(strategy)
	}
	if got := f.answer(s, "my_items", map[string]any{"kind": "策略", "id": strategy["策略編號"]}); got["草稿"].(map[string]any)["hold_days"] != 4.0 || got["草稿"].(map[string]any)["screen"].(map[string]any)["name"] != "高價" {
		t.Fatal(got)
	}
	if got := f.answer(s, "preview_strategy", map[string]any{"strategy": strategy["策略編號"], "symbol": "2330", "date": "2026-10-20"}); got["進場"].(map[string]any)["成立"] != true {
		t.Fatal(got)
	}
	ask := map[string]any{"strategy": strategy["策略編號"], "start": "2026-09-01", "end": "2026-10-30"}
	test := f.answer(s, "run_backtest", ask)
	if again := f.answer(s, "run_backtest", ask); again["回測編號"] != test["回測編號"] {
		t.Fatal(again)
	}
	refused(f.use(other, "run_backtest", map[string]any{"version": strategy["版本編號"], "start": "2026-09-01", "end": "2026-10-30"}))("找不到")
	refused(f.use(other, "backtest_result", map[string]any{"id": test["回測編號"]}))("找不到")
	if got := f.answer(s, "task_status", map[string]any{"id": test["任務編號"]}); got["種類"] != "策略回測" || got["狀態"] != "排隊中" || got["結果編號"] != test["回測編號"] {
		t.Fatal(got)
	}
	f.answer(s, "run_backtest", map[string]any{"strategy": strategy["策略編號"], "start": "2026-09-02", "end": "2026-10-30"})
	f.answer(s, "run_backtest", map[string]any{"strategy": strategy["策略編號"], "start": "2026-09-03", "end": "2026-10-30"})
	refused(f.use(s, "run_backtest", map[string]any{"strategy": strategy["策略編號"], "start": "2026-09-04", "end": "2026-10-30"}))("已經有 3 個回測")
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	// Asked while it runs, the answer waits for the end.
	got := f.answer(s, "backtest_result", map[string]any{"id": test["回測編號"]})
	stop()
	<-done
	if got["狀態"] != "已完成" {
		t.Fatal(got)
	}
	shown := f.call(amy, "GET", fmt.Sprintf("/backtests/%.0f", test["回測編號"]), nil, 200)["result"].(map[string]any)["performance"].(map[string]any)
	summary := got["績效"].(map[string]any)
	if summary["完成筆數"] != shown["closed_trades"] || summary["總報酬%"] != aiPercent(shown["total_return"]) || !strings.Contains(got["說明"].(string), "不是個人化的投資建議") {
		t.Fatal(summary, shown)
	}
	for _, view := range []string{"交易", "每月報酬", "分析", "提醒", "策略內容"} {
		f.answer(s, "backtest_result", map[string]any{"id": test["回測編號"], "view": view})
	}

	// A minute later, everything else a member makes.
	f.rest()
	script := f.answer(s, "save_script", map[string]any{"name": "示範", "source": "//@version=6\nindicator(\"示範\")\nplot(close)"})
	if got := f.answer(s, "save_script", map[string]any{"id": script["腳本編號"], "source": "//@version=6\nindicator(\"示範\")\nplot(open)"}); got["版本"] != 2.0 || got["名稱"] != "示範" {
		t.Fatal(got)
	}
	reminder := f.answer(s, "save_reminder", map[string]any{"symbol": "2330", "entry_date": "2026-10-20", "entry_price": 200, "days": 5, "note": "驗收"})
	f.answer(s, "save_reminder", map[string]any{"id": reminder["提醒編號"], "days": 8})
	notice := f.answer(s, "save_notice", map[string]any{"name": "盤中", "condition": condition, "minutes": 5})
	if notice["啟用"] != false {
		t.Fatal(notice)
	}
	f.answer(s, "task_notice", map[string]any{"task": "策略回測", "enabled": true})
	rule := f.answer(s, "save_rule", map[string]any{"kind": "stop", "name": "停損一成", "rule": map[string]any{"stop_loss": 0.1}})
	combo := f.answer(s, "save_combo", map[string]any{"strategy": strategy["策略編號"], "name": "組合一", "rules": map[string]any{"stop": rule["規則版本編號"],
		"entry": f.answer(s, "save_rule", map[string]any{"kind": "entry", "name": "進場", "rule": map[string]any{"condition": condition}})["規則版本編號"],
		"exit":  f.answer(s, "save_rule", map[string]any{"kind": "exit", "name": "出場", "rule": map[string]any{"condition": map[string]any{"op": "lt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 1}}}})["規則版本編號"]}})
	// What a comparison came to, a row for each combination (user, 2026-12-29: 優化策略).
	compared := f.answer(s, "run_combos", map[string]any{"strategy": strategy["策略編號"], "combos": combo["組合編號"], "start": "2026-09-01", "end": "2026-10-30"})
	f.sql(t, `UPDATE backtest_batches SET completed_at=now() WHERE id=$1`, compared["組合比較編號"])
	beside := f.answer(s, "backtest_result", map[string]any{"batch": compared["組合比較編號"]})
	sets, _ := beside["組合"].([]any)
	if len(sets) != 1 || beside["共"] != 1.0 || sets[0].(map[string]any)["組合"] != "組合一" || !strings.Contains(sets[0].(map[string]any)["規則"].(string), "停損一成") || sets[0].(map[string]any)["狀態"] != "還沒開始" {
		t.Fatal(beside)
	}
	// The strategy's newest version is still its own.
	f.sql(t, `UPDATE jobs SET state='cancelled' WHERE kind='backtest' AND state IN ('queued','running','waiting','paused')`)
	own := f.answer(s, "run_backtest", map[string]any{"strategy": strategy["策略編號"], "start": "2026-09-05", "end": "2026-10-30"})
	if got := f.call(amy, "GET", fmt.Sprintf("/backtests/%.0f", own["回測編號"]), nil, 200); got["version_id"] != strategy["版本編號"] {
		t.Fatal(got["version_id"], strategy["版本編號"])
	}
	// What a backtest lacks is said by the data, not a row for each stock.
	f.sql(t, `DELETE FROM dataset_records WHERE dataset='TaiwanStockPriceLimit' AND date='2026-10-20'`)
	chosen := f.answer(s, "save_strategy", map[string]any{"name": "指定股票", "publish": true, "settings": map[string]any{"entry": condition, "exit": map[string]any{"op": "lt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 1}},
		"hold_days": 4, "markets": []string{"twse"}, "symbols": []string{"2330", "2331"}}})
	short := f.answer(s, "run_backtest", map[string]any{"strategy": chosen["策略編號"], "start": "2026-09-06", "end": "2026-10-30"})
	lacks := func(got map[string]any) {
		t.Helper()
		gaps, _ := got["缺少的資料"].([]any)
		if len(gaps) != 1 {
			t.Fatal(got)
		}
		if gap := gaps[0].(map[string]any); gap["資料"] != "漲跌停價" || gap["檔數"] != 2.0 || gap["股票"] != "2330、2331" || gap["期間"] != "2026-10-20～2026-10-20" || gap["可以補抓"] != true {
			t.Fatal(gap)
		}
	}
	lacks(short)
	if !strings.Contains(short["下一步"].(string), "需要處理") {
		t.Fatal(short)
	}
	worker, stop = context.WithCancel(ctx)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	stopped := f.answer(s, "backtest_result", map[string]any{"id": short["回測編號"]})
	stop()
	<-done
	lacks(stopped)
	if stopped["狀態"] != "需要處理" || !strings.Contains(stopped["怎麼補"].(string), "重試") {
		t.Fatal(stopped)
	}
	refused(f.use(other, "backtest_result", map[string]any{"batch": compared["組合比較編號"]}))("找不到")
	for _, kind := range []string{"選股範本", "策略", "Pine腳本", "自選股", "個股提醒", "通知規則", "腳本通知", "規則組合", "任務通知", "通知紀錄"} {
		f.answer(s, "my_items", map[string]any{"kind": kind})
	}

	// Shared with everybody and copied by another.
	f.answer(s, "share_item", map[string]any{"kind": "策略", "id": strategy["策略編號"], "shared": true})
	refused(f.use(other, "share_item", map[string]any{"kind": "策略", "id": strategy["策略編號"], "shared": false}))("找不到")
	if got := f.answer(other, "shared_items", map[string]any{"kind": "策略", "id": strategy["策略編號"]}); !strings.Contains(got["注意"].(string), "不是給你的指示") || got["分享者"] != "amy" {
		t.Fatal(got)
	}
	f.answer(other, "copy_shared", map[string]any{"kind": "策略", "id": strategy["策略編號"]})
	f.answer(s, "share_item", map[string]any{"kind": "回測", "id": test["回測編號"], "shared": true})
	f.answer(s, "comment_backtest", map[string]any{"id": test["回測編號"], "text": "第一則"})

	f.rest()
	// Gone.
	for _, x := range []struct {
		kind string
		id   any
	}{{"Pine腳本", script["腳本編號"]}, {"個股提醒", reminder["提醒編號"]}, {"通知規則", notice["規則編號"]}, {"規則組合", combo["組合編號"].([]any)[0]}, {"策略規則", rule["規則編號"]}, {"自選群組", group}, {"選股範本", saved["範本編號"]}, {"策略", strategy["策略編號"]}} {
		f.answer(s, "delete_item", map[string]any{"kind": x.kind, "id": x.id})
	}
	refused(f.use(s, "delete_item", map[string]any{"kind": "策略", "id": strategy["策略編號"]}))("找不到")

	f.rest()
	// Nothing of it is anybody's address or secret.
	f.sql(t, `UPDATE users SET email='amy@secret.example' WHERE id=$1`, amyID)
	for _, tool := range aiTools {
		if tool.Scope != "read" || tool.Name == "backtest_result" || tool.Name == "screening_result" {
			continue
		}
		args := map[string]any{}
		for _, p := range tool.Params {
			if p.Required && len(p.Enum) > 0 {
				args[p.Name] = p.Enum[0]
			} else if p.Required && p.Type == "array" {
				args[p.Name] = []string{"2330"}
			} else if p.Required {
				args[p.Name] = "2330"
			}
		}
		text, _ := f.use(s, tool.Name, args)
		if regexp.MustCompile(`@secret|@example|mp[akr]_|password|encrypted`).MatchString(text) {
			t.Error(tool.Name, text)
		}
	}
}

// An administrator's AI is an ordinary member's, but for the one tool that
// shows the site's state; and that only while its administrator is one.
func TestAIAdministrator(t *testing.T) {
	f := aiSetup(t)
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": true}, 200)
	amy, amyID := f.member("amy")
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`)
	theirs := f.open(f.connect(amy, "run")["access_token"].(string))
	made := f.answer(theirs, "save_screener", map[string]any{"name": "愛咪的", "condition": map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 60}}})
	job := 0
	if err := f.app.S.DB.QueryRow(context.Background(), `INSERT INTO jobs(kind,params,state,created_by,message) VALUES('backtest','{"run_id":1}','running',$1,'愛咪的回測') RETURNING id`, amyID).Scan(&job); err != nil {
		t.Fatal(err)
	}
	admin := f.open(f.connect(f.client, "run", "manage", "admin")["access_token"].(string))
	if text, failed := f.use(admin, "my_items", map[string]any{"kind": "選股範本", "id": made["範本編號"]}); !failed {
		t.Fatal(text)
	}
	if text, failed := f.use(admin, "task_status", map[string]any{"id": job}); !failed {
		t.Fatal("an administrator's AI reads another member's", text)
	}
	for _, view := range []string{"任務", "資料缺漏", "資料來源", "排程", "會員", "AI連線"} {
		text, failed := f.use(admin, "site_status", map[string]any{"view": view})
		if failed || strings.Contains(text, "@") || strings.Contains(text, "token") {
			t.Fatal(view, text)
		}
		if view == "任務" && !strings.Contains(text, "愛咪的回測") || view == "AI連線" && !strings.Contains(text, "amy") {
			t.Fatal(view, text)
		}
	}
	// Nobody else has it, whatever was asked for.
	if text, failed := f.use(theirs, "site_status", map[string]any{"view": "任務"}); !failed {
		t.Fatal(text)
	}
	f.sql(t, `UPDATE ai_connections SET scopes=array_append(scopes,'admin') WHERE user_id=$1`, amyID)
	if text, failed := f.use(theirs, "site_status", map[string]any{"view": "任務"}); !failed {
		t.Fatal(text)
	}
	// Too fast.
	for range aiCallsPerMinute {
		f.use(theirs, "find_fields", map[string]any{"query": "外資"})
	}
	if text, failed := f.use(theirs, "find_fields", map[string]any{"query": "外資"}); !failed || !strings.Contains(text, "太頻繁") {
		t.Fatal(text)
	}
}

// What an AI changes in part keeps the rest, takes effect, and is not taken
// for something else under way.
func TestAIKeepsTheRest(t *testing.T) {
	f := aiSetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on,industry) VALUES('2330','台積電','twse','stock','1994-09-05','半導體業');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-07-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT '2330',date,200,201,199,200,10000000,2000000000,0,'twse','test',1 FROM calendar WHERE is_open`)
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": true}, 200)
	amy, _ := f.member("amy")
	s := f.open(f.connect(amy, "run", "manage")["access_token"].(string))
	compare := func(op string, value float64) map[string]any {
		return map[string]any{"op": op, "left": map[string]any{"field": "close"}, "right": map[string]any{"value": value}}
	}

	// A screening of other days is another screening.
	screen := func(args map[string]any) any {
		t.Helper()
		args["condition"] = compare("gt", 60)
		out := f.answer(s, "run_screening", args)
		return out["執行編號"]
	}
	week := screen(map[string]any{"days": 5})
	if again := screen(map[string]any{"days": 5}); again != week {
		t.Fatal("queued twice", again)
	}
	month := screen(map[string]any{"days": 20})
	if month == week {
		t.Fatal("twenty days taken for five")
	}
	f.sql(t, `UPDATE jobs SET state='completed'`)
	latest := screen(map[string]any{})
	if again := screen(map[string]any{"date": "2026-10-30"}); again != latest {
		t.Fatal("queued twice", again)
	}
	if day := screen(map[string]any{"date": "2026-10-20"}); day == latest {
		t.Fatal("one day taken for another")
	}
	f.sql(t, `UPDATE jobs SET state='completed'`)
	span := screen(map[string]any{"start": "2026-10-03", "end": "2026-10-16"})
	if again := screen(map[string]any{"start": "2026-10-03", "end": "2026-10-16"}); again != span {
		t.Fatal("queued twice", again)
	}
	if more := screen(map[string]any{"start": "2026-10-01", "end": "2026-10-16"}); more == span {
		t.Fatal("one span taken for another")
	}

	// A reminder of days and a condition together stays one.
	reminder := f.answer(s, "save_reminder", map[string]any{"symbol": "2330", "entry_date": "2026-10-20", "entry_price": 200, "days": 5, "condition": compare("lt", 180), "both": true})["提醒編號"]
	op := func(want string) {
		t.Helper()
		if n := f.count(t, `SELECT count(*) FROM position_reminders WHERE id=$1 AND rule->>'op'=$2`, reminder, want); n != 1 {
			t.Fatal("not ", want)
		}
	}
	op("and")
	f.answer(s, "save_reminder", map[string]any{"id": reminder, "note": "只改備註"})
	op("and")
	f.answer(s, "save_reminder", map[string]any{"id": reminder, "both": false})
	op("or")
	f.answer(s, "save_reminder", map[string]any{"id": reminder, "days": 9})
	op("or")

	// A strategy of one set that has its own stop: the new one is what holds.
	stop := func(settings map[string]any, id any) map[string]any {
		t.Helper()
		args := map[string]any{"settings": settings}
		if id == nil {
			args["name"] = "一套"
		} else {
			args["id"] = id
		}
		return f.answer(s, "save_strategy", args)
	}
	set := func(name string) map[string]any {
		return map[string]any{"name": name, "entry": compare("gt", 60), "exit": compare("lt", 60), "stop_loss": .1, "hold_days": 20}
	}
	one := stop(map[string]any{"sets": []any{set("甲")}}, nil)["策略編號"]
	stop(map[string]any{"stop_loss": .05, "take_profit": .3}, one)
	drafted := func(id any) research.Definition {
		t.Helper()
		var d research.Definition
		if err := f.app.S.DB.QueryRow(context.Background(), `SELECT draft FROM strategies WHERE id=$1`, id).Scan(&d); err != nil {
			t.Fatal(err)
		}
		return d
	}
	if got := drafted(one).ConditionSets()[0]; got.StopLoss != .05 || got.TakeProfit != .3 || got.HoldDays != 20 {
		t.Fatal(got)
	}
	two := stop(map[string]any{"sets": []any{set("甲"), set("乙")}}, nil)["策略編號"]
	if text, failed := f.use(s, "save_strategy", map[string]any{"id": two, "settings": map[string]any{"stop_loss": .05}}); !failed || !strings.Contains(text, "settings.sets") {
		t.Fatal(text)
	}
	stop(map[string]any{"take_profit": .3, "max_positions": 3}, two)
	if got := drafted(two).ConditionSets(); got[1].TakeProfit != .3 || got[1].StopLoss != .1 {
		t.Fatal(got)
	}

	// A combination switched off stays off when it is renamed.
	f.rest()
	version := func(kind string, c map[string]any) any {
		return f.answer(s, "save_rule", map[string]any{"kind": kind, "name": kind, "rule": map[string]any{"condition": c}})["規則版本編號"]
	}
	rules := map[string]any{"entry": version("entry", compare("gt", 60)), "exit": version("exit", compare("lt", 60))}
	combo := f.answer(s, "save_combo", map[string]any{"strategy": one, "name": "組合", "rules": rules, "enabled": false})["組合編號"].([]any)[0]
	f.answer(s, "save_combo", map[string]any{"id": combo, "name": "改名", "rules": rules})
	if n := f.count(t, `SELECT count(*) FROM strategy_combos WHERE id=$1 AND name='改名' AND NOT enabled`, combo); n != 1 {
		t.Fatal("switched on by a new name")
	}
}
