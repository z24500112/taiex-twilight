package httpapi

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// A screen's matches go into the member's watchlist groups: a first pass, a
// refinement and a Pine Screener run each add their own matched stocks, a
// date range can add one day or all of them, and the groups only gain stocks.
func TestScreeningResultsJoinWatchGroups(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('1101','台泥','twse','stock'),('1102','亞泥','twse','stock'),('1103','嘉泥','twse','stock'),
		('1104','環泥','twse','stock'),('2330','台積電','twse','stock'),('2317','鴻海','twse','stock')`)
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	other := int64(f.count(t, `SELECT id FROM users WHERE username='another'`))
	run := func(user int64, definition string, days map[string]bool, done bool, parent any) int64 {
		t.Helper()
		job := f.count(t, `INSERT INTO jobs(kind,state) VALUES('screening',CASE WHEN $1 THEN 'completed' ELSE 'running' END) RETURNING id`, done)
		first, last := "", ""
		for day := range days {
			if first == "" || day < first {
				first = day
			}
			if day > last {
				last = day
			}
		}
		var rangeStart, rangeEnd any
		if len(days) > 1 {
			rangeStart, rangeEnd = first, last
		}
		id := int64(f.count(t, `INSERT INTO screening_runs(user_id,job_id,requested_date,date,range_start,range_end,definition,engine_version,revision,parent_run_id,completed_at)
			VALUES($1,$2,$3,$3,$4,$5,$6::jsonb,'test',1,$7,CASE WHEN $8 THEN now() END) RETURNING id`, user, job, last, rangeStart, rangeEnd, definition, parent, done))
		for day, complete := range days {
			f.sql(t, `INSERT INTO screening_run_days(run_id,date,universe,completed_at) VALUES($1,$2,'[]',CASE WHEN $3 THEN now() END)`, id, day, complete)
		}
		return id
	}
	result := func(run int64, day, symbol, status string) {
		f.sql(t, `INSERT INTO screening_results(run_id,date,symbol,status,payload) VALUES($1,$2,$3,$4,'{}')`, run, day, symbol, status)
	}
	call := func(run int64, body map[string]any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "POST", fmt.Sprintf("/screening-runs/%d/watchlist", run), body)
		if code != want {
			t.Fatalf("run %d %v: %d %v", run, body, code, out)
		}
		return out
	}
	members := func(group int64) []string {
		t.Helper()
		var out []string
		if e := f.app.S.DB.QueryRow(t.Context(), `SELECT COALESCE(array_agg(symbol ORDER BY symbol),'{}') FROM watchlist_group_members WHERE user_id=$1 AND group_id=$2`, f.uid, group).Scan(&out); e != nil {
			t.Fatal(e)
		}
		return out
	}
	rules := `{"condition":{"op":"and","children":[]}}`
	first := run(f.uid, rules, map[string]bool{"2026-12-07": true, "2026-12-08": true}, true, nil)
	result(first, "2026-12-07", "1101", "matched")
	result(first, "2026-12-07", "1102", "matched")
	result(first, "2026-12-08", "1102", "matched")
	result(first, "2026-12-08", "1103", "matched")
	result(first, "2026-12-07", "1104", "unmatched")
	result(first, "2026-12-08", "1104", "unknown")

	// The group already holds 1104; adding the day's matches keeps it.
	group := int64(f.count(t, `INSERT INTO watchlist_groups(user_id,name) VALUES($1,'波段') RETURNING id`, f.uid))
	f.sql(t, `INSERT INTO watchlist_group_members(user_id,group_id,symbol) VALUES($1,$2,'1104')`, f.uid, group)
	out := call(first, map[string]any{"group_ids": []int64{group}, "date": "2026-12-08"}, 200)
	if out["added"] != 2.0 || out["existing"] != 0.0 || out["total"] != 2.0 {
		t.Fatal(out)
	}
	if got := members(group); !reflect.DeepEqual(got, []string{"1102", "1103", "1104"}) {
		t.Fatal("one day", got)
	}
	// The whole range adds every day's matches; the second call adds nothing.
	out = call(first, map[string]any{"group_ids": []int64{group}, "scope": "range"}, 200)
	if out["added"] != 1.0 || out["existing"] != 2.0 || out["total"] != 3.0 {
		t.Fatal(out)
	}
	out = call(first, map[string]any{"group_ids": []int64{group}, "scope": "range"}, 200)
	if out["added"] != 0.0 || out["existing"] != 3.0 {
		t.Fatal("repeat", out)
	}
	if got := members(group); !reflect.DeepEqual(got, []string{"1101", "1102", "1103", "1104"}) {
		t.Fatal("range", got)
	}
	// Without a date the run's last day is used, as the results page shows.
	defaultGroup := int64(f.count(t, `SELECT id FROM watchlist_groups WHERE user_id=$1 AND is_default`, f.uid))
	call(first, map[string]any{"group_ids": []int64{defaultGroup}}, 200)
	if got := members(defaultGroup); !reflect.DeepEqual(got, []string{"1102", "1103"}) {
		t.Fatal("default day", got)
	}

	// A refinement adds its own, smaller list into a new group.
	refined := run(f.uid, rules, map[string]bool{"2026-12-08": true}, true, first)
	result(refined, "2026-12-08", "1103", "matched")
	result(refined, "2026-12-08", "1102", "unmatched")
	out = call(refined, map[string]any{"new_group": "  二次篩選 #9 12/08 "}, 200)
	created := int64(out["new_group_id"].(float64))
	if got := members(created); !reflect.DeepEqual(got, []string{"1103"}) {
		t.Fatal("refinement", got)
	}
	if groups := out["groups"].([]any); len(groups) != 1 || groups[0].(map[string]any)["name"] != "二次篩選 #9 12/08" {
		t.Fatal("new group name", out)
	}
	call(refined, map[string]any{"new_group": "二次篩選 #9 12/08"}, 409)
	call(refined, map[string]any{"new_group": strings.Repeat("長", 51)}, 400)
	call(refined, map[string]any{}, 400)
	call(refined, map[string]any{"group_ids": []int64{group}, "symbols": []string{"1103"}}, 400)
	call(refined, map[string]any{"group_ids": []int64{group}, "date": "2026-12-07"}, 400)
	call(refined, map[string]any{"group_ids": []int64{group}, "scope": "all"}, 400)

	// Unfinished days and ranges cannot be added yet.
	pending := run(f.uid, rules, map[string]bool{"2026-12-07": true, "2026-12-08": false}, false, nil)
	result(pending, "2026-12-07", "1101", "matched")
	call(pending, map[string]any{"group_ids": []int64{group}, "date": "2026-12-08"}, 409)
	call(pending, map[string]any{"group_ids": []int64{group}, "scope": "range"}, 409)
	call(pending, map[string]any{"group_ids": []int64{group}, "date": "2026-12-07"}, 200)

	// Pine Screener: only matched rows of that run, never an error row.
	pine := run(f.uid, `{"pine":{"name":"測試"}}`, map[string]bool{"2026-12-08": true}, true, nil)
	result(pine, "2026-12-08", "2330", "matched")
	result(pine, "2026-12-08", "2317", "unknown")
	call(pine, map[string]any{"group_ids": []int64{group}, "symbols": []string{"2317"}}, 400)
	call(pine, map[string]any{"group_ids": []int64{group}, "symbols": []string{"2330", "1101"}}, 400)
	call(pine, map[string]any{"group_ids": []int64{group}, "symbols": []string{" 2330"}}, 400)
	call(pine, map[string]any{"group_ids": []int64{group}}, 400)
	out = call(pine, map[string]any{"group_ids": []int64{group}, "symbols": []string{"2330", "2330"}}, 200)
	if out["added"] != 1.0 || out["total"] != 1.0 {
		t.Fatal("pine", out)
	}

	// Another member's run is not found; another member's group is refused.
	theirs := run(other, rules, map[string]bool{"2026-12-08": true}, true, nil)
	result(theirs, "2026-12-08", "1101", "matched")
	call(theirs, map[string]any{"group_ids": []int64{group}}, 404)
	theirGroup := int64(f.count(t, `SELECT id FROM watchlist_groups WHERE user_id=$1 AND is_default`, other))
	call(first, map[string]any{"group_ids": []int64{theirGroup}}, 400)
	if f.count(t, `SELECT count(*) FROM watchlist_group_members WHERE user_id=$1`, other) != 0 {
		t.Fatal("another member's group changed")
	}

	// A member keeps at most 50 groups, new ones included.
	f.sql(t, `INSERT INTO watchlist_groups(user_id,name) SELECT $1,'群組'||n FROM generate_series(1,50-(SELECT count(*) FROM watchlist_groups WHERE user_id=$1))n`, f.uid)
	out = call(first, map[string]any{"group_ids": []int64{group}, "new_group": "第51組"}, 400)
	if out["error"] != "每位會員最多50個群組" {
		t.Fatal(out)
	}
	// The failed request added nothing to the groups it named.
	if got := members(group); !reflect.DeepEqual(got, []string{"1101", "1102", "1103", "1104", "2330"}) {
		t.Fatal("after refusal", got)
	}
}
