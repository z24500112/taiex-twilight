package httpapi

import (
	"fmt"
	"testing"
)

// The 處置股 page's day: the stocks under disposition (and from tomorrow),
// the evening's candidates in level order with the member's watchlist marked,
// each level's next-day record, and the member's mail switch.
func TestDispositionDay(t *testing.T) {
	f := recoverySetup(t)
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, out)
		}
		return out
	}
	if out := call("GET", "/disposition", nil, 200); out["date"] != nil || len(out["watch"].([]any)) != 0 {
		t.Fatal("nothing computed yet", out)
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3051','力特','twse','stock'),('2485','兆赫','twse','stock'),('8155','博智','tpex','stock'),('6213','聯茂','twse','stock')`)
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d::date,extract(isodow FROM d)<6,'test' FROM generate_series('2026-12-01'::date,'2026-12-11'::date,interval '1 day') d`)
	// The days ahead are in the holiday schedule only.
	f.sql(t, `INSERT INTO market_calendar(date,is_open,night_open,source) SELECT d::date,extract(isodow FROM d)<6,false,'test' FROM generate_series('2026-12-01'::date,'2026-12-31'::date,interval '1 day') d
 ON CONFLICT(date) DO UPDATE SET is_open=excluded.is_open`)
	f.sql(t, fmt.Sprintf(`INSERT INTO watchlists(user_id,symbol) VALUES(%d,'2485')`, f.uid))
	f.sql(t, `INSERT INTO exchange_dispositions(market,announced_on,symbol,name,condition,measure,period_start,period_end,repeat,day_trade,match_minutes,prepay,content) VALUES
 ('twse','2026-12-11','3051','力特','連續三次','第一次處置','2026-12-14','2026-12-18',false,false,2,'partial',''),
 ('tpex','2026-12-10','8155','博智','連續3個營業日','第一次處置','2026-12-11','2026-12-17',false,false,2,'partial',''),
 ('twse','2026-12-07','6213','聯茂','連續三次及當日沖銷標準','第二次處置','2026-12-08','2026-12-16',true,true,2,'all',''),
 ('twse','2026-12-01','6213','聯茂','連續三次','第一次處置','2026-12-02','2026-12-08',false,false,2,'partial','')`)
	f.sql(t, `INSERT INTO disposition_watch(date,version,symbol,market,name,routes,needs_first,official,situation,level,distance,thresholds,evidence) VALUES
 ('2026-12-10','v1','3051','twse','力特','{first3}',true,true,'連續二次','高',0,'{"easiest":{"clause":1}}','{"percent":2.71}'),
 ('2026-12-10','v1','2485','twse','兆赫','{run5}',false,false,'連續4日','中',4.2,'{}','{}'),
 ('2026-12-11','v1','2485','twse','兆赫','{run5}',false,true,'連續四次','低',null,'{}','{}'),
 ('2026-12-11','v1','3051','twse','力特','{ten6}',false,false,'十日內五次','高',1,'{}','{}')`)
	f.sql(t, `INSERT INTO disposition_watch_days(date,version,signature,row_count) VALUES('2026-12-10','v1','x',2),('2026-12-11','v1','y',2)`)
	f.sql(t, `INSERT INTO exchange_attention(market,date,symbol,name,clauses,counted,description) VALUES('twse','2026-12-11','2485','兆赫','{1}',true,'漲幅達34.04%﹝第一款﹞')`)

	out := call("GET", "/disposition?date=2026-12-11", nil, 200)
	if out["date"] != "2026-12-11" || out["next"] != "2026-12-14" {
		t.Fatal(out["date"], out["next"])
	}
	active := out["active"].([]any)
	// 力特 starts tomorrow and comes first; 博智 has four business days left
	// from 12/11; 聯茂's second disposition runs to 12/16; its first ended.
	if len(active) != 3 {
		t.Fatal(active)
	}
	first := active[0].(map[string]any)
	if first["symbol"] != "3051" || first["starts_next"] != true || first["remaining"].(float64) != 5 {
		t.Fatal(first)
	}
	for _, a := range active[1:] {
		m := a.(map[string]any)
		switch m["symbol"] {
		case "8155":
			if m["remaining"].(float64) != 5 || m["starts_next"] != false {
				t.Fatal(m)
			}
		case "6213":
			if m["repeat"] != true || m["day_trade"] != true || m["prepay"] != "all" || m["remaining"].(float64) != 4 {
				t.Fatal(m)
			}
		default:
			t.Fatal(m)
		}
	}
	watch := out["watch"].([]any)
	if len(watch) != 2 || watch[0].(map[string]any)["symbol"] != "3051" {
		t.Fatal("高 first", watch)
	}
	zh := watch[1].(map[string]any)
	if zh["watched"] != true || zh["official"] != true || zh["last_description"] != "漲幅達34.04%﹝第一款﹞" || zh["distance"] != nil {
		t.Fatal(zh)
	}
	// 12/10's 高 (力特) was announced on 12/11, its 中 (兆赫) was not.
	levels := out["levels"].([]any)
	if len(levels) != 2 || fmt.Sprint(levels[0]) != "map[cases:1 hits:1 level:高]" || fmt.Sprint(levels[1]) != "map[cases:1 hits:0 level:中]" {
		t.Fatal(levels)
	}
	if out["history_from"] != "2026-12-10" || out["history_to"] != "2026-12-10" {
		t.Fatal(out["history_from"], out["history_to"])
	}
	if m := out["mail"].(map[string]any); m["enabled"] != true || m["site"] != false {
		t.Fatal(m)
	}
	// Without a date the latest computed day; a weekend asks for Friday's.
	if out := call("GET", "/disposition?date=2026-12-13", nil, 200); out["date"] != "2026-12-11" {
		t.Fatal(out["date"])
	}
	call("GET", "/disposition?date=12-11", nil, 400)
	if out := call("PUT", "/preferences/disposition-mail", map[string]any{"enabled": false}, 200); out["enabled"] != false {
		t.Fatal(out)
	}
	if out := call("GET", "/preferences/disposition-mail", nil, 200); out["enabled"] != false {
		t.Fatal(out)
	}
	call("PUT", "/preferences/disposition-mail", map[string]any{}, 400)

	// Versions: the default is the latest; an unknown one is refused.
	if out["default_version"] != "v1" || out["version"] != "v1" || len(out["versions"].([]any)) < 1 {
		t.Fatal(out["default_version"], out["version"])
	}
	call("GET", "/disposition?version=v0", nil, 400)
	call("GET", "/disposition/verification?version=v0", nil, 400)

	// The published days (from 12/11) are verified once the next business
	// day is computed: 12/11's candidates against 12/14's announcements.
	if v := call("GET", "/disposition/verification", nil, 200); len(v["days"].([]any)) != 0 || v["live_from"] != "2026-12-11" || v["target"].(float64) != 20 {
		t.Fatal("12/14 is not computed yet", v)
	}
	f.sql(t, `INSERT INTO disposition_watch_days(date,version,signature,row_count) VALUES('2026-12-14','v1','z',0)`)
	f.sql(t, `INSERT INTO exchange_dispositions(market,announced_on,symbol,name,condition,measure,period_start,period_end,repeat,day_trade,match_minutes,prepay,content) VALUES
 ('twse','2026-12-14','2485','兆赫','連續五次','第一次處置','2026-12-15','2026-12-21',false,false,2,'partial',''),
 ('twse','2026-12-14','6213','聯茂','最近十個營業日已有六次','第二次處置','2026-12-15','2026-12-21',true,false,2,'all','')`)
	v := call("GET", "/disposition/verification?version=v1", nil, 200)
	days := v["days"].([]any)
	if len(days) != 1 {
		t.Fatal(days)
	}
	d := days[0].(map[string]any)
	// 兆赫 (低) was announced, 力特 (高) was not, 聯茂 was not a candidate.
	if d["date"] != "2026-12-11" || d["next"] != "2026-12-14" || fmt.Sprint(d["levels"]) != "[map[cases:1 hits:0 level:高] map[cases:1 hits:1 level:低]]" ||
		fmt.Sprint(d["missed"]) != "[map[condition:最近十個營業日已有六次 name:聯茂 symbol:6213]]" ||
		fmt.Sprint(d["disposed"]) != "[map[condition:連續五次 level:低 name:兆赫 symbol:2485]]" || fmt.Sprint(d["wrong_high"]) != "[map[name:力特 symbol:3051]]" {
		t.Fatal(d)
	}
	records := v["records"].([]any)
	r := records[0].(map[string]any)
	if r["id"] != "v1" || fmt.Sprint(r["live"]) != "[map[cases:1 hits:0 level:高] map[cases:1 hits:1 level:低]]" ||
		fmt.Sprint(r["history"]) != "[map[cases:1 hits:1 level:高] map[cases:1 hits:0 level:中]]" {
		t.Fatal(r)
	}
}
