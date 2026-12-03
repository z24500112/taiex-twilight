package httpapi

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"twstock/internal/research"
)

func TestResearchChipConditions(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','籌碼測試','twse','stock','2000-01-01'),('0050','ETF測試','twse','etf','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-10-22','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT i.symbol,c.date,100,101,99,100,100000,10000000,'twse','test',1 FROM instruments i CROSS JOIN calendar c;
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT symbol,date,100,2100,1100,100,'test',2 FROM prices;
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,1000,1000,15,'test',2 FROM prices;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-09-01',1000000,'test',3),('2330','2026-10-21',2000000,'test',4);
 INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) VALUES('2330','2026-10-21','2026-10-21 09:00+08','regular',100,101,99,100,1000,1);`)
	get := func(path string) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(code, out)
		}
		return out
	}
	post := func(path string, body any) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "POST", path, body)
		if code < 200 || code >= 300 {
			t.Fatal(code, out)
		}
		return out
	}
	history := get("/indicators/2330/history?end=2026-10-20")["items"].([]any)
	point := history[len(history)-1].(map[string]any)
	d := research.DefaultDefinition()
	d.Symbols = []string{"2330"}
	d.Entry = research.Condition{Op: "and"}
	for _, actor := range []string{"foreign", "trust", "broker"} {
		for _, v := range point[actor].([]any) {
			w := v.(map[string]any)
			n := int(w["period"].(float64))
			for _, metric := range []string{"net_lots", "capital"} {
				want := w["ratio"].(float64)
				if metric == "net_lots" {
					want = w["net_shares"].(float64) / 1000
				}
				// Stay inside the existing 20 children/group limit.
				if len(d.Entry.Children) == 0 || len(d.Entry.Children[len(d.Entry.Children)-1].Children) == 8 {
					d.Entry.Children = append(d.Entry.Children, research.Condition{Op: "and"})
				}
				j := len(d.Entry.Children) - 1
				d.Entry.Children[j].Children = append(d.Entry.Children[j].Children, research.Condition{Op: "eq", Left: research.Operand{Field: fmt.Sprintf("%s_%s%d", actor, metric, n)}, Right: research.Operand{Value: want}})
			}
		}
	}
	preview := post("/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if preview["entry"].(map[string]any)["result"] != true {
		t.Fatal("30 fields differ from chart", preview)
	}
	if preview["values"].(map[string]any)["foreign_net"] != float64(-2000) {
		t.Fatal("legacy shares changed")
	}
	if preview["values"].(map[string]any)["foreign_net_lots30"] != -60. {
		t.Fatal("30-day exact research value differs from chart")
	}
	screen := research.DefaultScreen()
	screen.Symbols = d.Symbols
	screen.Condition = d.Entry
	screen.Sort = research.Operand{Field: "foreign_net_lots30"}
	run := post("/screening-runs", map[string]any{"date": "2026-10-20", "definition": screen})
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, jid, rid); err != nil {
		t.Fatal(err)
	}
	result := get(fmt.Sprintf("/screening-runs/%d/results/2330", rid))
	if result["status"] != "matched" || result["sort_value"] != float64(-60) || !reflect.DeepEqual(result["explanation"], preview["entry"]) {
		t.Fatal("screen preview mismatch", result)
	}
	// A later day's shares/data must never enter an earlier intraday signal.
	d.Type = "intraday"
	in, err := research.Load(ctx, f.app.S, d, research.Instrument{Symbol: "2330", Kind: "stock", Market: "twse", Listed: "2000-01-01"}, "2026-10-21", "2026-10-21")
	if err != nil {
		t.Fatal(err)
	}
	minutes := research.MinuteSignals(in, d)
	if len(minutes) == 0 || minutes[0].Values["trust_capital5"] != .005 || minutes[0].FieldInfo["trust_capital5"].Date != "2026-10-20" {
		t.Fatal("intraday lookahead", minutes)
	}
	// Shares are a requirement of ratios, never of net lots.
	f.sql(t, `DELETE FROM shares WHERE symbol='2330'`)
	d.Type = "short"
	d.Entry = research.Condition{Op: "eq", Left: research.Operand{Field: "trust_net_lots20"}, Right: research.Operand{Value: 20.}}
	preview = post("/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if preview["entry"].(map[string]any)["result"] != true {
		t.Fatal("lot field required shares")
	}
	pf, err := research.Inspect(ctx, f.app.S, d, "2026-10-20", "2026-10-20")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range pf.Missing {
		if m.Dataset == "每日籌碼指標" {
			t.Fatal(m)
		}
	}
	d.Entry.Left.Field = "trust_capital20"
	preview = post("/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if !strings.Contains(preview["entry"].(map[string]any)["reason"].(string), "歷史發行股數") {
		t.Fatal(preview)
	}
	pf, err = research.Inspect(ctx, f.app.S, d, "2026-10-20", "2026-10-20")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, m := range pf.Missing {
		if m.Dataset == "每日籌碼指標" {
			found = true
		}
	}
	if !found {
		t.Fatal("preflight omitted chip dependency")
	}
	// Legacy jobs retain their original five-day behavior, new jobs reject a missing price day.
	f.sql(t, `INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-09-01',1000000,'test',5);DELETE FROM prices WHERE symbol='2330' AND date='2026-10-19'`)
	screen.Sort = research.Operand{Field: "amount"}
	screen.Condition = research.Condition{Op: "eq", Left: research.Operand{Field: "trust_capital5"}, Right: research.Operand{Value: .005}}
	for _, version := range []string{research.LegacyEngineVersion, research.EngineVersion} {
		run = post("/screening-runs", map[string]any{"date": "2026-10-20", "definition": screen})
		rid, jid = int64(run["id"].(float64)), int64(run["job_id"].(float64))
		f.sql(t, `UPDATE screening_runs SET engine_version=$2 WHERE id=$1`, rid, version)
		f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
		if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, jid, rid); err != nil {
			t.Fatal(err)
		}
		result = get(fmt.Sprintf("/screening-runs/%d/results/2330", rid))
		want := "unknown"
		if version == research.LegacyEngineVersion {
			want = "matched"
		}
		if result["status"] != want || result["engine_version"] != version {
			t.Fatal("mixed engine versions", result)
		}
	}
	if f.count(t, `SELECT count(*) FROM jobs WHERE kind<>'screening'`) != 0 {
		t.Fatal("created a download/recompute job")
	}
}
