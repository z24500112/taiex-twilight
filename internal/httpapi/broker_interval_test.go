package httpapi

import (
	"context"
	"fmt"
	"testing"
	"twstock/internal/research"
)

func TestBrokerIntervalAPIsAndResearch(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','測試','twse','stock','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-10-01'::date,'2026-10-30','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) SELECT '2330',date,100,101,99,100,100000,'twse','test',1 FROM calendar;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-10-01',1000000,'test',2);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT '2330',date,2,3 FROM calendar;
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT '2330',date,'A','測試買方',1000,0,3 FROM calendar UNION ALL SELECT '2330',date,'a','測試賣方',0,200,3 FROM calendar;`)
	get := func(path string) map[string]any {
		t.Helper()
		code, v := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(code, v)
		}
		return v
	}
	before := f.count(t, "SELECT count(*) FROM jobs")
	missing := get("/indicators/2330/broker/ranking?end=1999-01-01&period=5&broker_rounding=daily_lots")
	if missing["status"] != "missing_data" || missing["rounding"] != "daily_lots" || missing["volume_basis"] != "daily_whole_lots" || missing["period"] != 5. || missing["to"] != "1999-01-01" || missing["net_shares"] != nil {
		t.Fatal(missing)
	}
	data := get("/indicators/2330/history?end=2026-10-30&algorithm=interval")
	items := data["items"].([]any)
	last := items[len(items)-1].(map[string]any)
	windows := last["broker"].([]any)
	if windows[3].(map[string]any)["net_shares"] != 16000. {
		t.Fatal(windows)
	}
	ranking := get("/indicators/2330/broker/ranking?end=2026-10-30&period=20")
	if ranking["net_shares"] != 16000. || len(ranking["buyers"].([]any)) != 1 || ranking["concentration"] != .008 {
		t.Fatal(ranking)
	}
	// Explicit whole-lot mode and exact default must never share cached results.
	whole := get("/indicators/2330/history?end=2026-10-30&algorithm=interval&broker_rounding=daily_lots")
	wholeItems := whole["items"].([]any)
	wholeWindows := wholeItems[len(wholeItems)-1].(map[string]any)["broker"].([]any)
	for j, n := range []int{1, 5, 10, 20} {
		w := wholeWindows[j].(map[string]any)
		r := get(fmt.Sprintf("/indicators/2330/broker/ranking?end=2026-10-30&period=%d&broker_rounding=daily_lots", n))
		if w["net_shares"] != float64(n)*1000 || w["ratio"] != float64(n)*.001 || r["net_shares"] != w["net_shares"] || r["ratio"] != w["ratio"] || r["rounding"] != "daily_lots" || r["volume_basis"] != "daily_whole_lots" {
			t.Fatal(n, w, r)
		}
	}
	if whole["broker_rounding"] != "daily_lots" || data["broker_rounding"] != "exact" || get("/indicators/2330/broker/ranking?end=2026-10-30&period=20")["net_shares"] != 16000. {
		t.Fatal("default compatibility")
	}
	for _, suffix := range []string{"&broker_rounding=bad", "&algorithm=daily&broker_rounding=daily_lots"} {
		code, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/history?end=2026-10-30"+suffix, nil)
		if code != 400 {
			t.Fatal(code, suffix)
		}
	}
	d := research.DefaultDefinition()
	d.Symbols = []string{"2330"}
	d.Entry = research.Condition{Op: "gte", Left: research.Operand{Field: "broker_interval_lots20"}, Right: research.Operand{Value: 16.}}
	code, preview := otpHTTP(t, f.client, f.srv.URL, "POST", "/strategies/preview", map[string]any{"symbol": "2330", "date": "2026-10-30", "definition": d})
	if code != 200 || preview["values"].(map[string]any)["broker_interval_lots20"] != 16. {
		t.Fatal(code, preview)
	}
	inst := research.Instrument{Symbol: "2330", Kind: "stock", Market: "twse", Listed: "2000-01-01"}
	input, err := research.LoadScreenVersion(context.Background(), f.app.S, d, inst, "2026-10-30", research.EngineVersion)
	if err != nil {
		t.Fatal(err)
	}
	if input.Daily[len(input.Daily)-1].Values["broker_interval_capital20"] != .016 {
		t.Fatal(input)
	}
	// A trading-day minute must not see that day's after-hours branch ranking.
	f.sql(t, `UPDATE broker_branch_daily SET buy=9000 WHERE date='2026-10-30' AND branch_id='A';
 INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
 VALUES('2330','2026-10-30','2026-10-30 09:00:00+08','regular',100,101,99,100,1000,4);`)
	d.Type = "intraday"
	minuteInput, err := research.Load(context.Background(), f.app.S, d, inst, "2026-10-30", "2026-10-30")
	if err != nil {
		t.Fatal(err)
	}
	if len(minuteInput.Minutes) != 1 || minuteInput.Minutes[0].Values["broker_interval_lots1"] != .8 || minuteInput.Minutes[0].FieldInfo["broker_interval_lots1"].Date != "2026-10-29" {
		t.Fatal("after-hours ranking leaked into minute", minuteInput.Minutes)
	}
	f.sql(t, `DELETE FROM broker_branch_days WHERE date='2026-10-29';`)
	gap := get("/indicators/2330/history?end=2026-10-30&algorithm=interval")
	if gap["data_version"] == data["data_version"] {
		t.Fatal("stale cached input")
	}
	r := get("/indicators/2330/broker/ranking?end=2026-10-30&period=5")
	if r["net_shares"] != nil || len(r["missing_dates"].([]any)) != 1 {
		t.Fatal(r)
	}
	if f.count(t, "SELECT count(*) FROM jobs") != before {
		t.Fatal("read triggered downloads")
	}
}
