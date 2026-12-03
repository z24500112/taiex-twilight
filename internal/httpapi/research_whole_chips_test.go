package httpapi

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"twstock/internal/research"
)

func TestResearchWholeChipConditions(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','整張驗收','twse','stock','2000-01-01'),('0050','ETF驗收','twse','etf','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-10-22','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT i.symbol,c.date,100,101,99,100,100999,10000000,'twse','test',1 FROM instruments i CROSS JOIN calendar c;
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT symbol,date,1499,501,500,1200,'test',2 FROM prices;
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,2000,500,15,'test',2 FROM prices;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-09-01',1000123,'test',3),('2330','2026-10-21',2000123,'test',4);
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT symbol,date,2,3 FROM prices;
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT symbol,date,'A','買方',2000,0,3 FROM prices UNION ALL SELECT symbol,date,'a','賣方',0,500,3 FROM prices;
 INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) VALUES('2330','2026-10-21','2026-10-21 09:00+08','regular',100,101,99,100,1000,1);`)
	request := func(method, path string, body any) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code < 200 || code >= 300 {
			t.Fatal(code, out)
		}
		return out
	}
	fields := request("GET", "/rule-fields", nil)
	count := 0
	for _, raw := range fields["items"].([]any) {
		c := raw.(map[string]any)
		if strings.Contains(c["id"].(string), "_whole_") {
			count++
			if c["frequency"] != "daily" || c["implemented"] != true {
				t.Fatal(c)
			}
		}
	}
	if count != 30 {
		t.Fatal(count)
	}
	h := request("GET", "/indicators/2330/history?end=2026-10-20&algorithm=interval&foreign_rounding=daily_lots&trust_rounding=daily_lots&broker_rounding=daily_lots", nil)["items"].([]any)
	point := h[len(h)-1].(map[string]any)
	d := research.DefaultDefinition()
	d.Symbols = []string{"2330"}
	d.Entry = research.Condition{Op: "and"}
	for _, actor := range []string{"foreign", "trust", "broker"} {
		group := research.Condition{Op: "and"}
		prefix := actor
		if actor == "broker" {
			prefix = "broker_interval"
		}
		for _, item := range point[actor].([]any) {
			w := item.(map[string]any)
			n := int(w["period"].(float64))
			for _, metric := range []string{"lots", "capital"} {
				want := w["ratio"].(float64)
				if metric == "lots" {
					want = w["net_shares"].(float64) / 1000
				}
				group.Children = append(group.Children, research.Condition{Op: "eq", Left: research.Operand{Field: fmt.Sprintf("%s_whole_%s%d", prefix, metric, n)}, Right: research.Operand{Value: want}})
			}
		}
		d.Entry.Children = append(d.Entry.Children, group)
	}
	d.Exit = research.Condition{Op: "or", Children: []research.Condition{{Op: "lt", Left: research.Operand{Field: "trust_whole_lots5"}, Right: research.Operand{Value: 0.}}, {Op: "gt", Left: research.Operand{Field: "volume_sma5_pct"}, Right: research.Operand{Value: 2.}}}}
	d.Sort = research.Operand{Field: "broker_interval_whole_lots30"}
	preview := request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if preview["entry"].(map[string]any)["result"] != true || preview["exit"].(map[string]any)["result"] != true {
		t.Fatal("chart mismatch", preview)
	}
	values := preview["values"].(map[string]any)
	if values["foreign_whole_lots30"] != 30. {
		t.Fatal("30-day whole-lot research value differs from chart")
	}
	if values["foreign_whole_lots5"] != 5. || values["trust_whole_lots5"] != -5. || values["broker_interval_whole_lots5"] != 10. || values["foreign_net_lots5"] != 4.99 || values["broker_interval_lots5"] != 7.5 {
		t.Fatal(values)
	}
	saved := request("POST", "/strategies", map[string]any{"name": "整張＋精算驗收", "definition": d})
	if f.count(t, `SELECT count(*) FROM strategies WHERE id=$1 AND draft#>>'{sort,field}'='broker_interval_whole_lots30'`, int64(saved["id"].(float64))) != 1 {
		t.Fatal("save")
	}
	screen := research.DefaultScreen()
	screen.Symbols = d.Symbols
	screen.Condition = d.Entry
	screen.Sort = d.Sort
	run := request("POST", "/screening-runs", map[string]any{"date": "2026-10-20", "definition": screen})
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, jid, rid); err != nil {
		t.Fatal(err)
	}
	result := request("GET", fmt.Sprintf("/screening-runs/%d/results/2330", rid), nil)
	if result["status"] != "matched" || result["sort_value"] != 60. || !reflect.DeepEqual(result["explanation"], preview["entry"]) {
		t.Fatal("screen parity", result)
	}
	inst := research.Instrument{Symbol: "2330", Kind: "stock", Market: "twse", Listed: "2000-01-01"}
	// Previous-day issued shares and chips must be inherited for intraday.
	d.Type = "intraday"
	in, err := research.Load(ctx, f.app.S, d, inst, "2026-10-21", "2026-10-21")
	if err != nil {
		t.Fatal(err)
	}
	minutes := research.MinuteSignals(in, d)
	if len(minutes) == 0 || minutes[0].Values["foreign_whole_capital5"] != 5000./1000123 || minutes[0].FieldInfo["broker_interval_whole_lots30"].Date != "2026-10-20" {
		t.Fatal("lookahead", minutes)
	}
	d.Type = "short"
	for _, version := range []string{research.VolumeEngineVersion, research.EngineVersion} {
		old, err := research.LoadScreenVersion(ctx, f.app.S, d, inst, "2026-10-20", version)
		if err != nil {
			t.Fatal(err)
		}
		v := old.Daily[len(old.Daily)-1].Values
		if v["broker_interval_lots5"] != 7.5 || v["volume_sma5_pct"] != 1. {
			t.Fatal("old engine changed", v)
		}
		if version == research.VolumeEngineVersion && v["foreign_whole_lots5"] != nil {
			t.Fatal("new field leaked into old engine")
		}
	}
	// Missing shares do not block lot conditions or their preflight dependencies.
	f.sql(t, `DELETE FROM shares WHERE symbol='2330'`)
	d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "foreign_whole_lots20"}, Right: research.Operand{Value: 0.}}
	d.Exit = d.Entry
	p := request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if p["entry"].(map[string]any)["result"] != true {
		t.Fatal(p)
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
	d.Entry.Left.Field = "foreign_whole_capital20"
	p = request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if p["entry"].(map[string]any)["result"] != nil || !strings.Contains(p["entry"].(map[string]any)["reason"].(string), "歷史發行股數") {
		t.Fatal(p)
	}
	// Later source edits do not rewrite the frozen screening result.
	f.sql(t, `UPDATE institutional SET trust_buy=NULL WHERE symbol='2330' AND date='2026-10-19';DELETE FROM broker_branch_days WHERE symbol='2330' AND date='2026-10-19'`)
	if got := request("GET", fmt.Sprintf("/screening-runs/%d/results/2330", rid), nil); !reflect.DeepEqual(got, result) {
		t.Fatal("saved result changed")
	}
	d.Entry = research.Condition{Op: "or", Children: []research.Condition{{Op: "gt", Left: research.Operand{Field: "foreign_whole_lots5"}, Right: research.Operand{Value: 0.}}, {Op: "gt", Left: research.Operand{Field: "broker_interval_whole_lots5"}, Right: research.Operand{Value: 0.}}}}
	p = request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	e := p["entry"].(map[string]any)
	if e["result"] != true || e["children"].([]any)[1].(map[string]any)["reason"] == "" {
		t.Fatal("OR lost unknown evidence", e)
	}
	if f.count(t, `SELECT count(*) FROM jobs WHERE kind<>'screening'`) != 0 {
		t.Fatal("download triggered")
	}
}
