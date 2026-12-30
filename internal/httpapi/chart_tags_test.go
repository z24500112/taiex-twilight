package httpapi

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

const chartTagScript = "//@version=6\nindicator('示範', overlay=true)\nif close > open\n    label.new(bar_index, high, '紅K')\n"

// K線標籤: the member's own, up to five; one with a script of the library
// follows it, and keeps the last source once it is deleted there.
func TestChartTags(t *testing.T) {
	f := recoverySetup(t)
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d, want %d (%v)", method, path, code, want, out["error"])
		}
		return out
	}
	list := func() []any { t.Helper(); return call("GET", "/chart-tags", nil, 200)["items"].([]any) }
	tag := func(changes map[string]any) map[string]any {
		out := map[string]any{"name": " 紅K ", "source": chartTagScript, "match": "any", "phrases": []string{" 紅K ", "紅K", "突破"},
			"color": "red", "timeframes": []string{"5", "1D", "5"}, "enabled": true}
		for key, value := range changes {
			if value == nil {
				delete(out, key)
			} else {
				out[key] = value
			}
		}
		return out
	}
	path := func(item map[string]any) string { return fmt.Sprintf("/chart-tags/%.0f", item["id"].(float64)) }

	if got := call("GET", "/chart-tags", nil, 200); len(got["items"].([]any)) != 0 || got["limit"] != 5. {
		t.Fatal(got)
	}
	// What cannot be shown is refused, and says why.
	for _, bad := range []struct {
		changes map[string]any
		says    string
	}{
		{map[string]any{"name": " "}, "名稱"}, {map[string]any{"name": strings.Repeat("長", 41)}, "名稱"},
		{map[string]any{"color": "#ff0000"}, "顏色"}, {map[string]any{"timeframes": []string{}}, "週期"},
		{map[string]any{"timeframes": []string{"1D", "1W"}}, "週期"}, {map[string]any{"phrases": []string{" "}}, "要找的文字"},
		{map[string]any{"phrases": []string{"兩\n行"}}, "單行"}, {map[string]any{"match": "none"}, "顯示哪些"},
		{map[string]any{"source": ""}, "原始碼"}, {map[string]any{"source": "//@version=5\nindicator('x')"}, "K線標籤只接受 //@version=6"},
		{map[string]any{"source": "//@version=6\nstrategy('x')"}, "只接受指標"},
	} {
		if out := call("POST", "/chart-tags", tag(bad.changes), 400); !strings.Contains(out["error"].(string), bad.says) {
			t.Fatal(bad.changes, out)
		}
	}
	first := call("POST", "/chart-tags", tag(nil), 201)
	if first["name"] != "紅K" || first["script_id"] != nil || first["source"] != chartTagScript ||
		!reflect.DeepEqual(first["phrases"], []any{"紅K", "突破"}) || !reflect.DeepEqual(first["timeframes"], []any{"1D", "5"}) {
		t.Fatal(first)
	}
	// Without a script, a change keeps the one it has.
	changed := call("PUT", path(first), tag(map[string]any{"source": nil, "match": "drawn", "phrases": []string{}, "enabled": false}), 200)
	if changed["source"] != chartTagScript || changed["enabled"] != false || changed["match"] != "drawn" || changed["id"] != first["id"] {
		t.Fatal(changed)
	}

	// One of the library follows it.
	script := call("POST", "/pine-scripts", map[string]any{"name": "示範", "source": chartTagScript, "import_path": "", "revision": 0}, 201)
	library := fmt.Sprintf("/pine-scripts/%.0f", script["id"].(float64))
	second := call("POST", "/chart-tags", tag(map[string]any{"script_id": script["id"], "source": "給了也不用"}), 201)
	if second["source"] != chartTagScript || second["script_id"] != script["id"] {
		t.Fatal(second)
	}
	next := chartTagScript + "// 第二版\n"
	call("PUT", library, map[string]any{"name": "示範", "source": next, "import_path": "", "revision": 1}, 200)
	if items := list(); items[1].(map[string]any)["source"] != next || items[0].(map[string]any)["source"] != chartTagScript {
		t.Fatal(items)
	}
	// Saved there as a script no chart runs, the tag says so, and can still be switched off.
	call("PUT", library, map[string]any{"name": "示範", "source": "//@version=5\nindicator('x')", "import_path": "", "revision": 2}, 200)
	if items := list(); !strings.Contains(fmt.Sprint(items[1].(map[string]any)["problem"]), "//@version=6") || items[0].(map[string]any)["problem"] != nil {
		t.Fatal(items)
	}
	call("PUT", path(second), tag(map[string]any{"script_id": script["id"], "source": nil, "enabled": false}), 200)
	call("POST", "/chart-tags", tag(map[string]any{"script_id": script["id"]}), 400)
	call("PUT", library, map[string]any{"name": "示範", "source": next, "import_path": "", "revision": 3}, 200)
	call("DELETE", library, nil, 200)
	if last := list()[1].(map[string]any); last["source"] != next || last["script_id"] != nil {
		t.Fatal(last)
	}
	call("POST", "/chart-tags", tag(map[string]any{"script_id": script["id"]}), 404)

	// Five at most, and nobody else's.
	for range 3 {
		call("POST", "/chart-tags", tag(nil), 201)
	}
	call("POST", "/chart-tags", tag(nil), 409)
	other := f.count(t, `INSERT INTO users(username,password_hash,status,role) VALUES('other_tags','unused','active','member') RETURNING id`)
	foreign := f.count(t, `INSERT INTO chart_tags(user_id,name,source,color,timeframes) VALUES($1,'別人的',$2,'red','["1D"]') RETURNING id`, other, chartTagScript)
	theirs := f.count(t, `INSERT INTO pine_scripts(user_id,name,source) VALUES($1,'別人的',$2) RETURNING id`, other, chartTagScript)
	call("PUT", fmt.Sprintf("/chart-tags/%d", foreign), tag(nil), 404)
	call("DELETE", fmt.Sprintf("/chart-tags/%d", foreign), nil, 404)
	call("PUT", "/chart-tags/x", tag(nil), 404)
	call("PUT", path(first), tag(map[string]any{"script_id": theirs}), 404)
	if items := list(); len(items) != 5 {
		t.Fatal(items)
	}
	call("DELETE", path(first), nil, 200)
	call("DELETE", path(first), nil, 404)
	call("POST", "/chart-tags", tag(nil), 201)
	if n := f.count(t, `SELECT count(*) FROM chart_tags WHERE user_id=$1`, other); n != 1 {
		t.Fatal(n)
	}
}

// A tag of a 快速選股 template (user, 2026-12-31) follows the template, and
// asks for another once it is deleted; its days are the member's own to ask.
func TestChartTagsOfAScreener(t *testing.T) {
	f := recoverySetup(t)
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d, want %d (%v)", method, path, code, want, out["error"])
		}
		return out
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','甲','twse','stock','2000-01-01'),('6488','乙','tpex','stock','2000-01-01');
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-06-01'::date,'2026-09-30','1 day')d;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
	SELECT i.symbol,c.date,100,111,99,CASE WHEN extract(isodow from c.date)=3 THEN 110 ELSE 100 END,1000000,100000000,1,i.market,'test',1 FROM instruments i CROSS JOIN calendar c WHERE c.is_open`)
	definition := func(over float64, market string) map[string]any {
		return map[string]any{"markets": []string{market}, "symbols": []string{}, "condition": map[string]any{"op": "and", "children": []any{map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": over}}}},
			"sort": map[string]any{"field": "close"}, "descending": true}
	}
	screener := call("POST", "/screeners", map[string]any{"name": "站上一百零五", "definition": definition(105, "twse")}, 200)["id"].(float64)
	days := func(symbol, query string) []any {
		t.Helper()
		return call("GET", fmt.Sprintf("/screeners/%.0f/days?symbol=%s&%s", screener, symbol, query), nil, 200)["days"].([]any)
	}
	if got := days("2330", "from=2026-09-01&end=2026-09-20"); !reflect.DeepEqual(got, []any{"2026-09-02", "2026-09-09", "2026-09-16"}) {
		t.Fatal(got)
	}
	if got := call("GET", fmt.Sprintf("/screeners/%.0f/days?symbol=2330&end=2026-09-30", screener), nil, 200); got["earliest"] != "2026-06-01" || got["from"] != "2026-06-01" || len(got["days"].([]any)) != 18 {
		t.Fatal(got)
	}
	if got := days("6488", "end=2026-09-30"); len(got) != 0 {
		t.Fatal("another market", got)
	}
	if got := days("0000", "end=2026-09-30"); len(got) != 0 {
		t.Fatal("no such stock", got)
	}
	for _, query := range []string{"end=2026-09-30", "symbol=2330", "symbol=2330&end=x", "symbol=2330&end=2026-09-30&from=1"} {
		call("GET", fmt.Sprintf("/screeners/%.0f/days?%s", screener, query), nil, 400)
	}

	tag := map[string]any{"kind": "screener", "name": "", "screener_id": screener, "color": "red", "enabled": true, "match": "any", "timeframes": []string{"5"}, "phrases": []string{"x"}, "source": "給了也不用"}
	call("POST", "/chart-tags", tag, 400)
	tag["name"] = "站上"
	made := call("POST", "/chart-tags", tag, 201)
	if made["kind"] != "screener" || made["screener_id"] != screener || made["match"] != "drawn" || made["source"] != "" || !reflect.DeepEqual(made["timeframes"], []any{"1D"}) || len(made["phrases"].([]any)) != 0 {
		t.Fatal(made)
	}
	item := func() map[string]any {
		t.Helper()
		return call("GET", "/chart-tags", nil, 200)["items"].([]any)[0].(map[string]any)
	}
	before := item()
	if before["screener"] != "站上一百零五" || before["version"] == nil || before["problem"] != nil {
		t.Fatal(before)
	}
	// The template changed: the tag has another version, the days are others.
	call("PUT", fmt.Sprintf("/screeners/%.0f", screener), map[string]any{"name": "站上九十", "definition": definition(90, "twse")}, 200)
	if after := item(); after["screener"] != "站上九十" || after["version"] == before["version"] {
		t.Fatal(after)
	}
	if got := days("2330", "from=2026-09-01&end=2026-09-04"); len(got) != 4 {
		t.Fatal(got)
	}
	path := fmt.Sprintf("/chart-tags/%.0f", made["id"].(float64))
	change := func(changes map[string]any, want int) map[string]any {
		t.Helper()
		body := map[string]any{"kind": "screener", "name": "站上", "screener_id": screener, "color": "red", "enabled": true}
		for key, value := range changes {
			body[key] = value
		}
		return call("PUT", path, body, want)
	}
	change(map[string]any{"kind": "script", "source": chartTagScript, "match": "drawn", "timeframes": []string{"1D"}}, 400)
	change(map[string]any{"kind": "else"}, 400)
	change(map[string]any{"screener_id": nil}, 400)
	if got := change(map[string]any{"enabled": false}, 200); got["enabled"] != false || got["screener_id"] != screener {
		t.Fatal(got)
	}
	// A template that has no days of a stock says why.
	timed := definition(90, "twse")
	timed["condition"] = map[string]any{"op": "gt", "left": map[string]any{"field": "intraday_price", "at": "10:00"}, "right": map[string]any{"value": 1}}
	live := call("POST", "/screeners", map[string]any{"name": "盤中", "definition": timed}, 200)["id"].(float64)
	if out := change(map[string]any{"screener_id": live}, 400); !strings.Contains(out["error"].(string), "盤中價") {
		t.Fatal(out)
	}
	call("GET", fmt.Sprintf("/screeners/%.0f/days?symbol=2330&end=2026-09-30", live), nil, 400)
	call("PUT", fmt.Sprintf("/screeners/%.0f", screener), map[string]any{"name": "站上九十", "definition": timed}, 200)
	if got := item(); !strings.Contains(fmt.Sprint(got["problem"]), "盤中價") {
		t.Fatal(got)
	}
	change(map[string]any{"enabled": true}, 200)
	// Deleted, it asks for another, and can still be switched off.
	call("DELETE", fmt.Sprintf("/screeners/%.0f", screener), nil, 200)
	if got := item(); got["screener_id"] != nil || !strings.Contains(fmt.Sprint(got["problem"]), "已經刪除") {
		t.Fatal(got)
	}
	change(map[string]any{"screener_id": nil, "enabled": false}, 200)
	change(nil, 404)

	// Nobody else's template, for a tag or for its days.
	other := f.count(t, `INSERT INTO users(username,password_hash,status,role) VALUES('other_screens','unused','active','member') RETURNING id`)
	theirs := f.count(t, `INSERT INTO screeners(user_id,name,definition) SELECT $1,'別人的',definition FROM screeners LIMIT 1 RETURNING id`, other)
	change(map[string]any{"screener_id": theirs}, 404)
	call("GET", fmt.Sprintf("/screeners/%d/days?symbol=2330&end=2026-09-30", theirs), nil, 404)
}
