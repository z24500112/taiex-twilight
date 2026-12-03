package httpapi

import (
	"context"
	"fmt"
	"reflect"
	"testing"
	"twstock/internal/research"
)

func TestThirtyDayChipAPIAndRanking(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','30日驗收','twse','stock','2000-01-01'),('9799','歷史缺漏','twse','stock','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-10-30','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT '2330',date,1000123,'twse','test',1 FROM calendar;
 INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('9799','2026-10-30',1000,'twse','test',1);
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT '2330',date,1499,501,500,1200,'test',2 FROM calendar;
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT '2330',date,1500,500,15,'test',2 FROM calendar;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-09-01',1000000,'test',3),('2330','2026-10-30',2000000,'test',4);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT '2330',date,2,3 FROM calendar;
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT '2330',date,'A','買方',1501,100,3 FROM calendar UNION ALL SELECT '2330',date,'B','賣方',500,1200,3 FROM calendar;`)
	get := func(path string) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(code, out)
		}
		return out
	}
	window := func(out map[string]any, actor string, period int) map[string]any {
		t.Helper()
		items := out["items"].([]any)
		windows := items[len(items)-1].(map[string]any)[actor].([]any)
		if len(windows) != 5 {
			t.Fatalf("%s: expected five windows, got %d", actor, len(windows))
		}
		for _, raw := range windows {
			v := raw.(map[string]any)
			if v["period"] == float64(period) {
				return v
			}
		}
		t.Fatal("missing period", period)
		return nil
	}
	base := "/indicators/2330/history?end=2026-10-30"
	exact := get(base + "&algorithm=daily")
	if window(exact, "foreign", 30)["net_shares"] != 29940. || window(exact, "trust", 30)["net_shares"] != -21000. || window(exact, "broker", 30)["net_shares"] != 30000. || window(exact, "foreign", 30)["ratio"] != .01497 {
		t.Fatal("exact 30-day totals or cutoff capital")
	}
	whole := get(base + "&algorithm=daily&foreign_rounding=daily_lots&trust_rounding=daily_lots")
	if window(whole, "foreign", 30)["net_shares"] != 30000. || window(whole, "trust", 30)["net_shares"] != -30000. || window(whole, "broker", 30)["net_shares"] != 30000. {
		t.Fatal("daily rounding or broker legacy mode changed")
	}
	for _, mode := range []string{"exact", "daily_lots"} {
		history := get(base + "&algorithm=interval&broker_rounding=" + mode)
		ranking := get("/indicators/2330/broker/ranking?end=2026-10-30&period=30&broker_rounding=" + mode)
		want := 21030.
		if mode == "daily_lots" {
			want = 0
		}
		w := window(history, "broker", 30)
		if w["net_shares"] != want || ranking["net_shares"] != want || ranking["ratio"] != w["ratio"] || ranking["from"] != w["from"] || ranking["to"] != "2026-10-30" || len(ranking["buyers"].([]any)) != 1 || len(ranking["sellers"].([]any)) != 1 {
			t.Fatal("30-day ranking evidence mismatch", mode, ranking, w)
		}
		field := "broker_interval_capital30"
		if mode == "daily_lots" {
			field = "broker_interval_whole_capital30"
		}
		d := research.DefaultDefinition()
		d.Symbols = []string{"2330"}
		d.Entry = research.Condition{Op: "eq", Left: research.Operand{Field: field}, Right: research.Operand{Value: w["ratio"]}}
		d.Exit = d.Entry
		d.Sort = research.Operand{Field: field}
		inst := research.Instrument{Symbol: "2330", Market: "twse", Kind: "stock", Listed: "2000-01-01"}
		full, err := research.Load(context.Background(), f.app.S, d, inst, "2026-10-30", "2026-10-30")
		if err != nil {
			t.Fatal(err)
		}
		quick, err := research.LoadScreen(context.Background(), f.app.S, d, inst, "2026-10-30")
		if err != nil {
			t.Fatal(err)
		}
		fv, qv := full.Daily[len(full.Daily)-1], quick.Daily[len(quick.Daily)-1]
		if fv.Values[field] != w["ratio"] || qv.Values[field] != w["ratio"] || !reflect.DeepEqual(research.Evaluate(d.Entry, full.Daily, len(full.Daily)-1), research.Evaluate(d.Entry, quick.Daily, len(quick.Daily)-1)) {
			t.Fatal("30-day strategy/screening/chart parity", mode)
		}
	}
	// Retain missing prehistory as trading sessions: never call 20 rows a 30-day window.
	sparse := window(get("/indicators/9799/history?end=2026-10-30"), "foreign", 30)
	if sparse["status"] != "missing_data" || len(sparse["missing_dates"].([]any)) != 30 || sparse["net_shares"] != nil {
		t.Fatal("29-session warmup was not retained", sparse)
	}
	for _, n := range []int{0, 29, 31} {
		code, _ := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/indicators/2330/broker/ranking?end=2026-10-30&period=%d", n), nil)
		if code != 400 {
			t.Fatal("unexpected period accepted", n, code)
		}
	}
	f.sql(t, `DELETE FROM institutional WHERE symbol='2330' AND date=(SELECT date FROM calendar ORDER BY date DESC OFFSET 24 LIMIT 1);
 DELETE FROM broker_branch_days WHERE symbol='2330' AND date=(SELECT date FROM calendar ORDER BY date DESC OFFSET 24 LIMIT 1);`)
	missing := get(base + "&algorithm=interval")
	for _, actor := range []string{"foreign", "trust", "broker"} {
		w := window(missing, actor, 30)
		if w["status"] != "missing_data" || w["net_shares"] != nil || len(w["missing_dates"].([]any)) != 1 || window(missing, actor, 20)["net_shares"] == nil {
			t.Fatal("missing source day must invalidate only affected periods", actor, w)
		}
	}
	ranking := get("/indicators/2330/broker/ranking?end=2026-10-30&period=30")
	if ranking["status"] != "missing_data" || ranking["net_shares"] != nil {
		t.Fatal("ranking concealed missing branch day", ranking)
	}
	d := research.DefaultDefinition()
	d.Symbols = []string{"2330"}
	d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "broker_interval_lots30"}, Right: research.Operand{Value: 0.}}
	d.Exit = d.Entry
	preflight, err := research.Inspect(context.Background(), f.app.S, d, "2026-10-30", "2026-10-30")
	if err != nil {
		t.Fatal(err)
	}
	foundMissing := false
	for _, m := range preflight.Missing {
		if m.Dataset == "每日籌碼指標" {
			foundMissing = true
		}
	}
	if !foundMissing {
		t.Fatal("30-day dependency omitted from preflight")
	}
	if f.count(t, `SELECT count(*) FROM jobs`) != 0 {
		t.Fatal("chart reads must not create download work")
	}
}
