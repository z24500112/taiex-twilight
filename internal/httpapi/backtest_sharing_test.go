package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"twstock/internal/research"
)

// A backtest stays its owner's until shared. Shared, every active member
// reads the whole result, copies its version into a strategy draft of their
// own (with a copy of the 快速選股 template it follows, never the sharer's
// watchlist) and comments on it; comments others write after a member last
// read the thread are unread for those who follow it.
func TestBacktestSharingCommentsAndCopies(t *testing.T) {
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
		var list []map[string]any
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
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES
		('another','unused','另一位','active','member'),('gone','unused','','suspended','member')`)
	var other, gone int64
	f.app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='another'`).Scan(&other)
	f.app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='gone'`).Scan(&gone)

	// Another member's strategy: v1 a 僅自選股 pool fixed at publishing, v2 a
	// pool that follows their template as it was then.
	screen := research.DefaultScreen()
	screen.Symbols = []string{"2330", "2317"}
	screenRaw, _ := json.Marshal(screen)
	theirTemplate := insert(`INSERT INTO screeners(user_id,name,definition) VALUES($1,'別人範本',$2)`, other, screenRaw)
	watch := research.DefaultDefinition()
	watch.WatchOnly, watch.WatchGroupIDs, watch.Symbols, watch.WatchedOn = true, []int64{7}, []string{"2330"}, "2026-12-01"
	watchRaw, _ := json.Marshal(watch)
	pooled := research.DefaultDefinition()
	pooled.Screen = &research.PoolScreen{ScreenerID: theirTemplate, Name: "別人範本", Definition: &screen}
	pooledRaw, _ := json.Marshal(pooled)
	theirs := insert(`INSERT INTO strategies(user_id,name,draft) VALUES($1,'分享策略',$2)`, other, pooledRaw)
	v1 := insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,1,$2)`, theirs, watchRaw)
	v2 := insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,2,$2)`, theirs, pooledRaw)
	run := func(owner, version int64, shared bool) int64 {
		job := insert(`INSERT INTO jobs(kind,state) VALUES('backtest','completed')`)
		return insert(`INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version,shared_at,result)
			VALUES($1,$2,$3,'2026-10-16','2026-10-20','test',CASE WHEN $4 THEN now() END,'{"performance":{"total_return":0.5,"win_rate":0.8}}')`, owner, version, job, shared)
	}
	private := run(other, v2, false)
	shared := run(other, v2, true)
	sharedWatch := run(other, v1, true)
	goneStrategy := insert(`INSERT INTO strategies(user_id,name,draft) VALUES($1,'停權者策略',$2)`, gone, watchRaw)
	goneRun := run(gone, insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,1,$2)`, goneStrategy, watchRaw), true)

	// Not shared, or shared by a suspended member: a member has nothing to
	// read or do; the administrator reads it from the data center (user,
	// 2026-12-21) and still neither comments nor copies.
	for _, id := range []int64{private, goneRun} {
		if got := call("GET", fmt.Sprintf("/backtests/%d", id), nil, 200); got["mine"] != false || got["owner"] == nil {
			t.Fatal(got)
		}
		call("GET", fmt.Sprintf("/backtests/%d/equity", id), nil, 200)
		call("GET", fmt.Sprintf("/backtests/%d/comments", id), nil, 200)
		call("POST", fmt.Sprintf("/backtests/%d/comments", id), map[string]any{"body": "看不到"}, 404)
		call("POST", fmt.Sprintf("/backtests/%d/copy-strategy", id), nil, 404)
	}
	f.sql(t, `UPDATE users SET role='member' WHERE username='recovery_admin'`)
	for _, id := range []int64{private, goneRun} {
		call("GET", fmt.Sprintf("/backtests/%d", id), nil, 404)
		call("GET", fmt.Sprintf("/backtests/%d/equity", id), nil, 404)
		call("GET", fmt.Sprintf("/backtests/%d/comments", id), nil, 404)
		call("POST", fmt.Sprintf("/backtests/%d/comments", id), map[string]any{"body": "看不到"}, 404)
		call("POST", fmt.Sprintf("/backtests/%d/copy-strategy", id), nil, 404)
	}
	f.sql(t, `UPDATE users SET role='admin' WHERE username='recovery_admin'`)
	// Shared: the whole result, with the sharer; only the owner shares it.
	got := call("GET", fmt.Sprintf("/backtests/%d", shared), nil, 200)
	if got["owner"] != "another" || got["mine"] != false || got["shared_at"] == nil || got["user_id"] != nil || got["definition"] == nil {
		t.Fatal(got)
	}
	call("GET", fmt.Sprintf("/backtests/%d/equity", shared), nil, 200)
	call("GET", fmt.Sprintf("/backtests/%d/trades", shared), nil, 200)
	call("PUT", fmt.Sprintf("/backtests/%d/sharing", shared), map[string]any{"shared": false}, 404)
	list := items(call("GET", "/shared/backtests", nil, 200))
	if len(list) != 2 || list[0]["owner"] != "another" || list[0]["name"] != "分享策略" ||
		list[0]["performance"].(map[string]any)["win_rate"] != 0.8 {
		t.Fatal(list)
	}
	if mine := items(call("GET", "/backtests", nil, 200)); len(mine) != 0 {
		t.Fatal("others' backtests are not the member's own", mine)
	}

	// Comments: shared ones only, 1-2000 characters.
	path := fmt.Sprintf("/backtests/%d/comments", shared)
	call("POST", path, map[string]any{"body": "  \n "}, 400)
	call("POST", path, map[string]any{"body": strings.Repeat("字", 2001)}, 400)
	mine := call("POST", path, map[string]any{"body": " 停損 25% 太寬？\r\n可以試 20% "}, 201)
	if mine["body"] != "停損 25% 太寬？\n可以試 20%" || mine["user"] != "recovery_admin" || mine["can_delete"] != true {
		t.Fatal(mine)
	}
	reply := insert(`INSERT INTO backtest_comments(backtest_id,user_id,body) VALUES($1,$2,'我試過，勝率會掉')`, shared, other)
	unread := call("GET", "/backtest-comments/unread", nil, 200)
	if unread["total"] != float64(1) || items(unread)[0]["backtest_id"] != float64(shared) {
		t.Fatal(unread)
	}
	thread := items(call("GET", path, nil, 200))
	if len(thread) != 2 || thread[0]["mine"] != true || thread[1]["user"] != "another" || thread[1]["can_delete"] != false {
		t.Fatal(thread)
	}
	if unread = call("GET", "/backtest-comments/unread", nil, 200); unread["total"] != float64(0) {
		t.Fatal("reading marks the thread read", unread)
	}
	// Someone else's thread the member never joined is not followed.
	insert(`INSERT INTO backtest_comments(backtest_id,user_id,body) VALUES($1,$2,'自己的筆記')`, sharedWatch, other)
	if unread = call("GET", "/backtest-comments/unread", nil, 200); unread["total"] != float64(0) {
		t.Fatal(unread)
	}
	call("DELETE", fmt.Sprintf("/backtest-comments/%d", reply), nil, 404)
	call("DELETE", fmt.Sprintf("/backtest-comments/%d", int64(mine["id"].(float64))), nil, 200)
	if n := f.count(t, `SELECT count(*) FROM backtest_comments WHERE backtest_id=$1`, shared); n != 1 {
		t.Fatal(n)
	}

	// Copies: a new draft of the member's; the template comes along, the
	// sharer's groups and the stocks fixed from their watchlist do not.
	copied := call("POST", fmt.Sprintf("/backtests/%d/copy-strategy", shared), nil, 201)
	if copied["name"] != fmt.Sprintf("分享策略 v2（回測 #%d，複製自 another）", shared) {
		t.Fatal(copied)
	}
	strategies := items(call("GET", "/strategies", nil, 200))
	if len(strategies) != 1 {
		t.Fatal(strategies)
	}
	draft := strategies[0]["draft"].(map[string]any)
	pool := draft["screen"].(map[string]any)
	if pool["definition"] != nil || pool["name"] != "別人範本（複製自 another）" || int64(pool["screener_id"].(float64)) == theirTemplate {
		t.Fatal(draft)
	}
	template := call("GET", fmt.Sprintf("/screeners/%d", int64(pool["screener_id"].(float64))), nil, 200)
	if fmt.Sprint(template["definition"].(map[string]any)["symbols"]) != "[2330 2317]" {
		t.Fatal(template)
	}
	call("POST", fmt.Sprintf("/backtests/%d/copy-strategy", sharedWatch), nil, 201)
	var copiedWatch research.Definition
	var raw []byte
	f.app.S.DB.QueryRow(ctx, `SELECT draft FROM strategies WHERE user_id=$1 ORDER BY id DESC LIMIT 1`, f.uid).Scan(&raw)
	json.Unmarshal(raw, &copiedWatch)
	if !copiedWatch.WatchOnly || copiedWatch.WatchGroupIDs != nil || copiedWatch.Symbols != nil || copiedWatch.WatchedOn != "" {
		t.Fatal(string(raw))
	}
	if f.count(t, `SELECT count(*) FROM strategies WHERE user_id=$1`, other) != 1 || f.count(t, `SELECT count(*) FROM screeners WHERE user_id=$1`, other) != 1 {
		t.Fatal("the sharer's strategy and template are untouched")
	}

	// The member's own backtest: their template linked again while it is
	// unchanged, copied as it was once it changed; never shared by default.
	ownTemplate := int64(call("POST", "/screeners", map[string]any{"name": "我的範本", "definition": screen}, 200)["id"].(float64))
	ownPooled := research.DefaultDefinition()
	ownPooled.Screen = &research.PoolScreen{ScreenerID: ownTemplate, Name: "我的範本", Definition: &screen}
	ownRaw, _ := json.Marshal(ownPooled)
	ownStrategy := insert(`INSERT INTO strategies(user_id,name,draft) VALUES($1,'我的策略',$2)`, f.uid, ownRaw)
	own := run(f.uid, insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,3,$2)`, ownStrategy, ownRaw), false)
	if got := call("GET", fmt.Sprintf("/backtests/%d", own), nil, 200); got["mine"] != true || got["shared_at"] != nil {
		t.Fatal(got)
	}
	linked := int64(call("POST", fmt.Sprintf("/backtests/%d/copy-strategy", own), nil, 201)["id"].(float64))
	f.app.S.DB.QueryRow(ctx, `SELECT draft FROM strategies WHERE id=$1`, linked).Scan(&raw)
	var restored research.Definition
	json.Unmarshal(raw, &restored)
	if restored.Screen.ScreenerID != ownTemplate || restored.Screen.Definition != nil {
		t.Fatal(string(raw))
	}
	changed := research.DefaultScreen()
	call("PUT", fmt.Sprintf("/screeners/%d", ownTemplate), map[string]any{"name": "我的範本", "definition": changed}, 200)
	call("POST", fmt.Sprintf("/backtests/%d/copy-strategy", own), nil, 201)
	if f.count(t, `SELECT count(*) FROM screeners WHERE user_id=$1 AND name=$2 AND definition->'symbols'='["2330","2317"]'`, f.uid, fmt.Sprintf("我的範本（回測 #%d）", own)) != 1 {
		t.Fatal("a changed template is copied as the version had it")
	}

	// Sharing the member's own: comments only while shared, the owner deletes
	// any of them, others' comments are unread for the owner.
	call("POST", fmt.Sprintf("/backtests/%d/comments", own), map[string]any{"body": "還沒分享"}, 409)
	call("PUT", fmt.Sprintf("/backtests/%d/sharing", own), map[string]any{"shared": true}, 200)
	theirComment := insert(`INSERT INTO backtest_comments(backtest_id,user_id,body) VALUES($1,$2,'加碼條件可以再放寬')`, own, other)
	ownRow := items(call("GET", "/backtests", nil, 200))[0]
	if ownRow["shared_at"] == nil || ownRow["comments"] != float64(1) || ownRow["unread"] != float64(1) {
		t.Fatal(ownRow)
	}
	call("DELETE", fmt.Sprintf("/backtest-comments/%d", theirComment), nil, 200)
	call("PUT", fmt.Sprintf("/backtests/%d/sharing", own), map[string]any{"shared": false}, 200)
	if out := call("GET", fmt.Sprintf("/backtests/%d/comments", own), nil, 200); out["open"] != false {
		t.Fatal(out)
	}

	// A shared strategy whose pool follows the sharer's template: the copy
	// brings the template along, so the member can publish it.
	f.sql(t, `UPDATE strategies SET shared_at=now() WHERE id=$1`, theirs)
	sharedCopy := int64(call("POST", fmt.Sprintf("/shared/strategies/%d/copy", theirs), nil, 201)["id"].(float64))
	f.app.S.DB.QueryRow(ctx, `SELECT draft FROM strategies WHERE id=$1`, sharedCopy).Scan(&raw)
	var fromShared research.Definition
	json.Unmarshal(raw, &fromShared)
	if fromShared.Screen == nil || fromShared.Screen.ScreenerID == theirTemplate ||
		f.count(t, `SELECT count(*) FROM screeners WHERE id=$1 AND user_id=$2`, fromShared.Screen.ScreenerID, f.uid) != 1 {
		t.Fatal(string(raw))
	}
}
