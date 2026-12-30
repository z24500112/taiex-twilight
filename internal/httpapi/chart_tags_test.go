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
