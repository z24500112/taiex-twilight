package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"twstock/internal/research"
)

// A member's 選股範本, 策略 and Pine 腳本 stay their own until shared. Shared
// ones are listed to every other active member with the sharer's username,
// can be read and copied, never edited, shared or deleted by anyone else; the
// copies leave out the sharer's watchlist groups and stay when sharing ends.
// Deleting a strategy keeps the backtests run on its versions.
func TestSharingIsOptInAndCopiesAreOwn(t *testing.T) {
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
	names := func(out map[string]any) (got []string) {
		for _, item := range items(out) {
			got = append(got, item["name"].(string))
		}
		return got
	}

	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES
		('another','unused','另一位','active','member'),('gone','unused','','suspended','member')`)
	var other, gone int64
	f.app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='another'`).Scan(&other)
	f.app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='gone'`).Scan(&gone)

	screen := research.DefaultScreen()
	screen.WatchOnly, screen.WatchGroupIDs = true, []int64{99}
	screen.Pine = &research.PineScreen{ScriptID: 5, Name: "別人的指標", Source: "//@version=6", Timeframe: "1D", Bars: 500}
	screenRaw, _ := json.Marshal(screen)
	strategy := research.DefaultDefinition()
	strategy.WatchOnly, strategy.WatchGroupIDs = true, []int64{7}
	strategyRaw, _ := json.Marshal(strategy)
	insert := func(q string, args ...any) int64 {
		t.Helper()
		var id int64
		if err := f.app.S.DB.QueryRow(ctx, q+` RETURNING id`, args...).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	privateScreen := insert(`INSERT INTO screeners(user_id,name,definition) VALUES($1,'私人範本',$2)`, other, screenRaw)
	sharedScreen := insert(`INSERT INTO screeners(user_id,name,definition,shared_at) VALUES($1,'分享範本',$2,now())`, other, screenRaw)
	insert(`INSERT INTO screeners(user_id,name,definition,shared_at) VALUES($1,'停權者範本',$2,now())`, gone, screenRaw)
	privateStrategy := insert(`INSERT INTO strategies(user_id,name,draft) VALUES($1,'私人策略',$2)`, other, strategyRaw)
	sharedStrategy := insert(`INSERT INTO strategies(user_id,name,draft,shared_at) VALUES($1,'分享策略',$2,now())`, other, strategyRaw)
	insert(`INSERT INTO strategies(user_id,name,draft,shared_at,deleted_at) VALUES($1,'已刪策略',$2,now(),now())`, other, strategyRaw)
	privateScript := insert(`INSERT INTO pine_scripts(user_id,name,source) VALUES($1,'私人腳本','//@version=6')`, other)
	sharedScript := insert(`INSERT INTO pine_scripts(user_id,name,source,import_path,shared_at) VALUES($1,'分享函式庫','//@version=6
library("lib")','another/lib/1',now())`, other)

	// Others' items: only the shared ones of active members, with the sharer.
	if got := fmt.Sprint(names(call("GET", "/shared/screeners", nil, 200))); got != "[分享範本]" {
		t.Fatal(got)
	}
	if got := fmt.Sprint(names(call("GET", "/shared/strategies", nil, 200))); got != "[分享策略]" {
		t.Fatal(got)
	}
	scripts := items(call("GET", "/shared/pine-scripts", nil, 200))
	if len(scripts) != 1 || scripts[0]["name"] != "分享函式庫" || scripts[0]["owner"] != "another" || scripts[0]["source"] != nil || scripts[0]["import_path"] != "another/lib/1" {
		t.Fatal(scripts)
	}
	template := items(call("GET", "/shared/screeners", nil, 200))[0]
	definition := template["definition"].(map[string]any)
	if template["owner"] != "another" || template["watch_groups"] != true || definition["watch_group_ids"] != nil || definition["pine"] != nil || definition["watch_only"] != true {
		t.Fatal(template)
	}
	shown := items(call("GET", "/shared/strategies", nil, 200))[0]
	if shown["draft"].(map[string]any)["watch_group_ids"] != nil || shown["watch_groups"] != true {
		t.Fatal(shown)
	}
	if out := call("GET", fmt.Sprintf("/shared/pine-scripts/%d", sharedScript), nil, 200); out["source"] != "//@version=6\nlibrary(\"lib\")" || out["owner"] != "another" {
		t.Fatal(out)
	}
	call("GET", fmt.Sprintf("/shared/pine-scripts/%d", privateScript), nil, 404)

	// Nobody but the owner reads, edits, shares or deletes the originals.
	call("GET", fmt.Sprintf("/screeners/%d", sharedScreen), nil, 404)
	call("GET", fmt.Sprintf("/pine-scripts/%d", sharedScript), nil, 404)
	call("PUT", fmt.Sprintf("/screeners/%d", sharedScreen), map[string]any{"name": "改名", "definition": research.DefaultScreen()}, 404)
	call("PUT", fmt.Sprintf("/strategies/%d", sharedStrategy), map[string]any{"name": "改名", "definition": research.DefaultDefinition()}, 404)
	call("POST", fmt.Sprintf("/strategies/%d/versions", sharedStrategy), nil, 404)
	for _, path := range []string{"/screeners/%d", "/strategies/%d", "/pine-scripts/%d"} {
		id := map[string]int64{"/screeners/%d": sharedScreen, "/strategies/%d": sharedStrategy, "/pine-scripts/%d": sharedScript}[path]
		call("PUT", fmt.Sprintf(path+"/sharing", id), map[string]any{"shared": false}, 404)
		call("DELETE", fmt.Sprintf(path, id), nil, 404)
	}
	if f.count(t, `SELECT count(*) FROM screeners WHERE user_id=$1 AND shared_at IS NOT NULL AND name='分享範本'`, other) != 1 ||
		f.count(t, `SELECT count(*) FROM strategies WHERE user_id=$1 AND deleted_at IS NULL AND shared_at IS NOT NULL`, other) != 1 ||
		f.count(t, `SELECT count(*) FROM pine_scripts WHERE user_id=$1`, other) != 2 {
		t.Fatal("another member's items changed")
	}

	// Copies: shared items only, the member's own, without the sharer's groups.
	for _, path := range []string{"/shared/screeners/%d/copy", "/shared/strategies/%d/copy", "/shared/pine-scripts/%d/copy"} {
		id := map[string]int64{"/shared/screeners/%d/copy": privateScreen, "/shared/strategies/%d/copy": privateStrategy, "/shared/pine-scripts/%d/copy": privateScript}[path]
		call("POST", fmt.Sprintf(path, id), nil, 404)
	}
	copied := call("POST", fmt.Sprintf("/shared/screeners/%d/copy", sharedScreen), nil, 201)
	mine := call("GET", fmt.Sprintf("/screeners/%d", int64(copied["id"].(float64))), nil, 200)
	minedef := mine["definition"].(map[string]any)
	if mine["name"] != "分享範本" || mine["shared_at"] != nil || minedef["watch_group_ids"] != nil || minedef["pine"] != nil || minedef["watch_only"] != true {
		t.Fatal(mine)
	}
	copiedStrategy := int64(call("POST", fmt.Sprintf("/shared/strategies/%d/copy", sharedStrategy), nil, 201)["id"].(float64))
	var ownStrategies []map[string]any
	for _, s := range items(call("GET", "/strategies", nil, 200)) {
		ownStrategies = append(ownStrategies, s)
	}
	if len(ownStrategies) != 1 || int64(ownStrategies[0]["id"].(float64)) != copiedStrategy || ownStrategies[0]["draft"].(map[string]any)["watch_group_ids"] != nil {
		t.Fatal(ownStrategies)
	}
	call("POST", fmt.Sprintf("/shared/pine-scripts/%d/copy", sharedScript), nil, 201)
	call("POST", fmt.Sprintf("/shared/pine-scripts/%d/copy", sharedScript), nil, 409)
	if f.count(t, `SELECT count(*) FROM pine_scripts WHERE user_id=$1 AND import_path='another/lib/1'`, f.uid) != 1 {
		t.Fatal("copied library")
	}

	// The sharer stops sharing: gone from the list, the copies stay.
	f.sql(t, `UPDATE screeners SET shared_at=NULL WHERE user_id=$1`, other)
	if got := items(call("GET", "/shared/screeners", nil, 200)); len(got) != 0 {
		t.Fatal(got)
	}
	call("GET", fmt.Sprintf("/screeners/%d", int64(copied["id"].(float64))), nil, 200)

	// The member's own: sharing on keeps its first time, off clears it.
	own := int64(call("POST", "/screeners", map[string]any{"name": "我的範本", "definition": research.DefaultScreen()}, 200)["id"].(float64))
	call("PUT", fmt.Sprintf("/screeners/%d/sharing", own), map[string]any{}, 400)
	first := call("PUT", fmt.Sprintf("/screeners/%d/sharing", own), map[string]any{"shared": true}, 200)
	again := call("PUT", fmt.Sprintf("/screeners/%d/sharing", own), map[string]any{"shared": true}, 200)
	if first["shared"] != true || first["shared_at"] == nil || again["shared_at"] != first["shared_at"] {
		t.Fatal(first, again)
	}
	if got := call("GET", fmt.Sprintf("/screeners/%d", own), nil, 200); got["shared_at"] == nil {
		t.Fatal(got)
	}
	if off := call("PUT", fmt.Sprintf("/screeners/%d/sharing", own), map[string]any{"shared": false}, 200); off["shared"] != false || off["shared_at"] != nil {
		t.Fatal(off)
	}
	script := int64(call("POST", "/pine-scripts", map[string]any{"name": "我的腳本", "source": "//@version=6\nindicator(\"x\")"}, 201)["id"].(float64))
	call("PUT", fmt.Sprintf("/pine-scripts/%d/sharing", script), map[string]any{"shared": true}, 200)
	listed := items(call("GET", "/pine-scripts", nil, 200))
	if listed[0]["name"] != "我的腳本" || listed[0]["shared_at"] == nil || listed[0]["revision"] != float64(1) {
		t.Fatal("sharing a script is not an edit", listed)
	}

	// Deleting a template removes it; deleting a strategy keeps its backtests.
	call("DELETE", fmt.Sprintf("/screeners/%d", own), nil, 200)
	call("GET", fmt.Sprintf("/screeners/%d", own), nil, 404)
	call("DELETE", fmt.Sprintf("/screeners/%d", own), nil, 404)
	call("PUT", fmt.Sprintf("/strategies/%d/sharing", copiedStrategy), map[string]any{"shared": true}, 200)
	version := insert(`INSERT INTO strategy_versions(strategy_id,version,definition) VALUES($1,1,$2)`, copiedStrategy, strategyRaw)
	job := insert(`INSERT INTO jobs(kind,state) VALUES('backtest','completed')`)
	run := insert(`INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version) VALUES($1,$2,$3,'2026-10-16','2026-10-20','test')`, f.uid, version, job)
	call("DELETE", fmt.Sprintf("/strategies/%d", copiedStrategy), nil, 200)
	call("DELETE", fmt.Sprintf("/strategies/%d", copiedStrategy), nil, 404)
	if got := items(call("GET", "/strategies", nil, 200)); len(got) != 0 {
		t.Fatal(got)
	}
	if f.count(t, `SELECT count(*) FROM strategies WHERE id=$1 AND shared_at IS NULL AND deleted_at IS NOT NULL`, copiedStrategy) != 1 {
		t.Fatal("a deleted strategy is no longer shared")
	}
	runs := items(call("GET", "/backtests", nil, 200))
	if len(runs) != 1 || int64(runs[0]["id"].(float64)) != run || runs[0]["strategy_deleted"] != true || runs[0]["name"] != "分享策略" {
		t.Fatal(runs)
	}
	if got := call("GET", fmt.Sprintf("/backtests/%d", run), nil, 200); got["strategy_deleted"] != true {
		t.Fatal(got)
	}
	call("GET", fmt.Sprintf("/strategies/%d/versions", copiedStrategy), nil, 200)
	if got := items(call("GET", fmt.Sprintf("/strategies/%d/versions", copiedStrategy), nil, 200)); len(got) != 0 {
		t.Fatal(got)
	}
	call("PUT", fmt.Sprintf("/strategies/%d", copiedStrategy), map[string]any{"name": "改名", "definition": research.DefaultDefinition()}, 404)
	call("POST", fmt.Sprintf("/strategies/%d/versions", copiedStrategy), nil, 404)
	call("PUT", fmt.Sprintf("/strategies/%d/sharing", copiedStrategy), map[string]any{"shared": true}, 404)
	call("POST", "/backtests/preflight", map[string]any{"version_id": version, "start": "2026-10-16", "end": "2026-10-20"}, 404)
}
