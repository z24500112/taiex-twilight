package httpapi

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"twstock/internal/research"
)

func TestScreeningWatchGroups(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES
		('0050','測試ETF','twse','etf','2020-01-01'),('9101','甲','twse','stock','2020-01-01'),
		('9102','乙','tpex','stock','2020-01-01'),('9103','丙','twse','stock','2020-01-01');
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT symbol,'2026-10-20',100,100,100,100,1000,100000,market,'test',1 FROM instruments;
		INSERT INTO users(username,password_hash,status,role) VALUES('foreign_member','unused','active','member');`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	group := func(name string, symbols ...string) int64 {
		t.Helper()
		out := request("POST", "/watchlist-groups", map[string]any{"name": name}, 200)
		id := int64(out["id"].(float64))
		if len(symbols) > 0 {
			request("POST", "/watchlists/import", map[string]any{"symbols": symbols, "group_ids": []int64{id}}, 200)
		}
		return id
	}
	a := group("群組甲", "0050", "9101")
	b := group("群組乙", "9101", "9102")
	empty := group("空群組")
	group("其他", "9103")
	d := research.DefaultScreen()
	d.WatchOnly = true
	d.IncludeETF = true
	d.Markets = []string{"twse", "tpex"}
	d.Condition = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.0}}
	body := map[string]any{"date": "2026-10-20"}
	preview := func(want ...string) {
		t.Helper()
		body["definition"] = d
		out := request("POST", "/screening-universe", body, 200)
		if fmt.Sprint(out["symbols"]) != fmt.Sprint(want) {
			t.Fatalf("symbols %v want %v", out, want)
		}
	}
	preview("0050", "9101", "9102", "9103")
	d.WatchGroupIDs = []int64{a, a, b}
	preview("0050", "9101", "9102")
	d.IncludeETF = false
	d.Markets = []string{"twse"}
	preview("9101")
	d.IncludeETF = true
	d.Markets = []string{"twse", "tpex"}
	d.Symbols = []string{"9102", "9103"}
	preview("9102")
	d.WatchGroupIDs = []int64{empty}
	preview()
	zero := request("POST", "/screening-runs", body, 202)
	if zero["total"] != float64(0) {
		t.Fatal(zero)
	}
	d.Symbols = nil
	d.WatchGroupIDs = []int64{a, a, b}
	body["definition"] = d
	tmpl := request("POST", "/screeners", map[string]any{"name": "群組範本", "definition": d}, 200)
	path := fmt.Sprintf("/screeners/%.0f", tmpl["id"])
	saved := request("GET", path, nil, 200)["definition"].(map[string]any)
	if !reflect.DeepEqual(saved["watch_group_ids"], []any{float64(a), float64(b)}) {
		t.Fatal(saved)
	}
	for _, ids := range []any{[]int{}, []int{f.count(t, "SELECT id FROM watchlist_groups WHERE user_id<>$1 LIMIT 1", f.uid)}} {
		saved["watch_group_ids"] = ids
		request("PUT", path, map[string]any{"name": "無效", "definition": saved}, 400)
		request("POST", "/screening-runs", map[string]any{"definition": saved}, 400)
		request("POST", "/screening-universe", map[string]any{"definition": saved}, 400)
	}
	d.WatchGroupIDs = []int64{a}
	body["definition"] = d
	parent := request("POST", "/screening-runs", body, 202)
	if parent["total"] != float64(2) {
		t.Fatal(parent)
	}
	// Changing group membership after queuing must not affect the worker's frozen input.
	request("DELETE", fmt.Sprintf("/watchlist-groups/%d", a), nil, 200)
	missing := request("POST", "/screening-runs", body, 400)
	if !strings.Contains(fmt.Sprint(missing["error"]), "重新選擇") {
		t.Fatal(missing)
	}
	finish := func(run map[string]any) {
		t.Helper()
		jid := int64(run["job_id"].(float64))
		f.sql(t, "UPDATE jobs SET state='running' WHERE id=$1", jid)
		if err := (research.ScreenWorker{S: f.app.S}).Step(context.Background(), jid, int64(run["id"].(float64))); err != nil {
			t.Fatal(err)
		}
	}
	finish(zero)
	finish(parent)
	export := request("GET", fmt.Sprintf("/screening-runs/%.0f/export?format=json&sort=symbol&direction=asc", parent["id"]), nil, 200)
	items := export["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["symbol"] != "0050" || items[1].(map[string]any)["symbol"] != "9101" {
		t.Fatal(items)
	}
	d.WatchGroupIDs = []int64{b}
	body["parent_run_id"] = parent["id"]
	delete(body, "date")
	preview("9101")
	child := request("POST", "/screening-runs", body, 202)
	if child["total"] != float64(1) || child["date"] != parent["date"] {
		t.Fatal(child)
	}
	finish(child)
	body["parent_run_id"] = child["id"]
	d.WatchGroupIDs = nil
	preview("9101")
}
