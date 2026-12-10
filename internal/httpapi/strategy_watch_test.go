package httpapi

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"twstock/internal/research"
)

// A strategy limited to the watchlist follows it while it is a draft; a
// published version keeps the stocks watched when it was published.
func TestStrategyVersionKeepsTheWatchedStocks(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('1101','台泥','twse','stock'),('2330','台積電','twse','stock'),('6488','環球晶','tpex','stock'),
		('0050','元大台灣50','twse','etf'),('7777','興櫃股','emerging','stock'),('2317','鴻海','twse','stock')`)
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) SELECT $1,s FROM unnest(ARRAY['1101','2330','6488','0050','7777']) s`, f.uid)
	swing := int64(f.count(t, `INSERT INTO watchlist_groups(user_id,name) VALUES($1,'波段') RETURNING id`, f.uid))
	f.sql(t, `INSERT INTO watchlist_group_members(user_id,group_id,symbol) VALUES($1,$2,'2330'),($1,$2,'6488')`, f.uid, swing)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, out)
		}
		return out
	}
	d := research.DefaultDefinition()
	d.WatchOnly = true
	// The latest version of a strategy, as the versions list gives it.
	publish := func(d research.Definition, want int) map[string]any {
		t.Helper()
		saved := request("POST", "/strategies", map[string]any{"name": "自選股策略", "definition": d}, 200)
		sid := int64(saved["id"].(float64))
		out := request("POST", fmt.Sprintf("/strategies/%d/versions", sid), map[string]any{}, want)
		if want != 201 {
			return out
		}
		versions := request("GET", fmt.Sprintf("/strategies/%d/versions", sid), nil, 200)["items"].([]any)
		// The draft keeps its choice, without the stocks a version takes.
		for _, item := range request("GET", "/strategies", nil, 200)["items"].([]any) {
			if s := item.(map[string]any); int64(s["id"].(float64)) == sid {
				draft := s["draft"].(map[string]any)
				typed, _ := draft["symbols"].([]any)
				if (draft["watch_only"] == true) != d.WatchOnly || draft["watched_on"] != nil || len(typed) != len(d.Symbols) {
					t.Fatalf("draft %v", draft)
				}
			}
		}
		return versions[0].(map[string]any)["definition"].(map[string]any)
	}
	symbols := func(definition map[string]any) string {
		out := []string{}
		for _, s := range definition["symbols"].([]any) {
			out = append(out, s.(string))
		}
		return strings.Join(out, ",")
	}
	// Every watched stock listed on either exchange; the ETF only when ETFs are in, the emerging stock never.
	all := publish(d, 201)
	if symbols(all) != "1101,2330,6488" || all["watch_only"] != true || all["watched_on"] == nil {
		t.Fatalf("all watched %v", all)
	}
	d.IncludeETF = true
	if got := symbols(publish(d, 201)); got != "0050,1101,2330,6488" {
		t.Fatalf("with ETFs %s", got)
	}
	// One exchange, the chosen groups, and symbols typed with them narrow the pool.
	d.IncludeETF, d.Markets = false, []string{"twse"}
	if got := symbols(publish(d, 201)); got != "1101,2330" {
		t.Fatalf("one exchange %s", got)
	}
	d.Markets, d.WatchGroupIDs = []string{"twse", "tpex"}, []int64{swing}
	if got := symbols(publish(d, 201)); got != "2330,6488" {
		t.Fatalf("group %s", got)
	}
	d.Symbols = []string{"6488", "2317"}
	if got := symbols(publish(d, 201)); got != "6488" {
		t.Fatalf("typed symbols %s", got)
	}
	// What is watched later does not reach a published version.
	d.Symbols, d.WatchGroupIDs = nil, nil
	saved := request("POST", "/strategies", map[string]any{"name": "固定", "definition": d}, 200)
	path := fmt.Sprintf("/strategies/%.0f/versions", saved["id"])
	request("POST", path, map[string]any{}, 201)
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'2317')`, f.uid)
	request("POST", path, map[string]any{}, 201)
	versions := request("GET", path, nil, 200)["items"].([]any)
	if later, first := symbols(versions[0].(map[string]any)["definition"].(map[string]any)), symbols(versions[1].(map[string]any)["definition"].(map[string]any)); later != "1101,2317,2330,6488" || first != "1101,2330,6488" {
		t.Fatalf("versions %s / %s", later, first)
	}
	// Nothing to trade: no version. Groups need the watchlist choice and at least one group.
	d.Symbols = []string{"2317"}
	f.sql(t, `DELETE FROM watchlists WHERE user_id=$1 AND symbol='2317'`, f.uid)
	if out := publish(d, 400); !strings.Contains(out["error"].(string), "無法發布") {
		t.Fatal(out)
	}
	d.Symbols = nil
	// As the page sends it: a group choice with no group ticked.
	empty := map[string]any{}
	raw, _ := json.Marshal(d)
	json.Unmarshal(raw, &empty)
	empty["watch_group_ids"] = []int64{}
	request("POST", "/strategies", map[string]any{"name": "空群組", "definition": empty}, 400)
	d.WatchOnly, d.WatchGroupIDs = false, []int64{swing}
	request("POST", "/strategies", map[string]any{"name": "未選自選股", "definition": d}, 400)
	// Without the watchlist choice a version is the draft as it was saved.
	plain := research.DefaultDefinition()
	plain.Symbols = []string{"2330"}
	if got := publish(plain, 201); symbols(got) != "2330" || got["watch_only"] != nil || got["watched_on"] != nil {
		t.Fatalf("plain version %v", got)
	}
}
