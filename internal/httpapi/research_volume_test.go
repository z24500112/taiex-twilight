package httpapi

import (
	"context"
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"twstock/internal/research"
)

func TestResearchVolumeConditions(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','量能測試','twse','stock','2000-01-01'),('0050','量能ETF','twse','etf','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-10-20','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT i.symbol,c.date,100,101,99,100,CASE WHEN c.date='2026-10-20' THEN 5000 ELSE 1000 END,10000000,'twse','test',7 FROM instruments i CROSS JOIN calendar c;
 INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
 SELECT '2330',d::date,d+interval '9 hour'+m*interval '1 minute','regular',100,101,99,100,1000+m,9 FROM generate_series('2026-10-12'::date,'2026-10-16','1 day')d CROSS JOIN generate_series(0,270)m;`)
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
		f := raw.(map[string]any)
		if strings.HasPrefix(f["id"].(string), "volume_sma") {
			count++
			if f["frequency"] != "bar" || f["algorithm"] != research.ChartVolumeAlgorithm || f["stock_only"] == true {
				t.Fatal(f)
			}
		}
	}
	if count != 3 {
		t.Fatal("catalogue", count)
	}
	d := research.DefaultDefinition()
	d.Symbols = []string{"2330"}
	d.IncludeETF = true
	d.Entry = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "gte", Left: research.Operand{Field: "volume_sma5_pct"}, Right: research.Operand{Value: 1.5}},
		{Op: "or", Children: []research.Condition{
			{Op: "gt", Left: research.Operand{Field: "volume_sma5_lots"}, Right: research.Operand{Field: "volume_sma20_lots"}},
			{Op: "gt", Left: research.Operand{Field: "trust_net_lots5"}, Right: research.Operand{Value: 0.}},
		}},
	}}
	d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "volume_sma5_pct"}, Right: research.Operand{Value: 1.}}
	d.Sort = research.Operand{Field: "volume_sma20_lots"}
	preview := request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	values := preview["values"].(map[string]any)
	if preview["entry"].(map[string]any)["result"] != true || values["volume_sma5_lots"] != 1.8 || values["volume_sma20_lots"] != 1.2 || math.Abs(values["volume_sma5_pct"].(float64)-5./1.8) > 1e-10 {
		t.Fatal(preview)
	}
	// Persist both entry and exit, retaining percent decimals and lot units.
	saved := request("POST", "/strategies", map[string]any{"name": "量能AND OR驗收", "definition": d})
	if f.count(t, `SELECT count(*) FROM strategies WHERE id=$1 AND (draft#>>'{entry,children,0,right,value}')::numeric=1.5 AND draft#>>'{exit,left,field}'='volume_sma5_pct'`, int64(saved["id"].(float64))) != 1 {
		t.Fatal("changed saved definition")
	}
	screen := research.DefaultScreen()
	screen.Symbols = []string{"2330", "0050"}
	screen.IncludeETF = true
	screen.Condition = d.Entry
	screen.Sort = d.Sort
	run := request("POST", "/screening-runs", map[string]any{"date": "2026-10-20", "definition": screen})
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, jid, rid); err != nil {
		t.Fatal(err)
	}
	for _, symbol := range screen.Symbols {
		result := request("GET", fmt.Sprintf("/screening-runs/%d/results/%s", rid, symbol), nil)
		if result["status"] != "matched" || result["sort_value"] != 1.2 || !reflect.DeepEqual(result["explanation"], preview["entry"]) {
			t.Fatal("screen mismatch", result)
		}
		if len(result["missing"].([]any)) == 0 {
			t.Fatal("OR must keep missing branch evidence")
		}
	}
	// Minute fields are recomputed on the selected interval, not copied from daily values.
	d.Type = "intraday"
	in, err := research.Load(ctx, f.app.S, d, research.Instrument{Symbol: "2330", Kind: "stock", Market: "twse", Listed: "2000-01-01"}, "2026-10-16", "2026-10-16")
	if err != nil {
		t.Fatal(err)
	}
	for _, interval := range []int{1, 5, 10, 15, 30, 60} {
		d.Interval = interval
		bars := research.MinuteSignals(in, d)
		end := len(bars) - 1
		if end < 19 {
			t.Fatal("warmup insufficient", interval)
		}
		sum5, sum20 := 0., 0.
		for i := end - 19; i <= end; i++ {
			if bars[i].VolumeMissing {
				t.Fatal("unexpected official gap", interval, bars[i].Key)
			}
			sum20 += bars[i].Volume
			if i >= end-4 {
				sum5 += bars[i].Volume
			}
		}
		for id, want := range map[string]float64{"volume_sma5_lots": sum5 / 5000, "volume_sma20_lots": sum20 / 20000, "volume_sma5_pct": bars[end].Volume / (sum5 / 5)} {
			got, ok := bars[end].Values[id].(float64)
			if !ok || math.Abs(got-want) > 1e-10 || bars[end].FieldInfo[id].Date != bars[end].Key {
				t.Fatal("minute value/evidence", interval, id, got, want, bars[end].FieldInfo[id])
			}
		}
	}
	for _, b := range in.Daily {
		for _, info := range b.FieldInfo {
			if info.Algorithm == research.ChartVolumeAlgorithm && strings.Contains(info.Date, "T") {
				t.Fatal("minute mutated daily evidence")
			}
		}
	}
	// A missing joined price row is unknown, never zero; no download is created.
	f.sql(t, `DELETE FROM prices WHERE symbol='2330' AND date='2026-10-16'`)
	d.Type = "short"
	d.Entry = research.Condition{Op: "not", Children: []research.Condition{{Op: "gte", Left: research.Operand{Field: "volume_sma5_lots"}, Right: research.Operand{Value: 0.}}}}
	unknown := request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	if unknown["entry"].(map[string]any)["result"] != nil {
		t.Fatal("missing volume became zero", unknown)
	}
	old := request("GET", fmt.Sprintf("/screening-runs/%d/results/2330", rid), nil)
	if old["values"].(map[string]any)["volume_sma5_lots"] != 1.8 {
		t.Fatal("source revision mutated saved result")
	}
	if f.count(t, `SELECT count(*) FROM jobs WHERE kind<>'screening'`) != 0 {
		t.Fatal("unexpected download")
	}
}
