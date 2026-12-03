package httpapi

import (
	"context"
	"fmt"
	"testing"
	"twstock/internal/research"
)

func TestWeeklyScreenConditionsPersistWeekEvidence(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','週資料測試','twse','stock','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-11-10','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT '2330',date,100,101,99,100,100000,10000000,'twse','test',1 FROM calendar;
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,source,revision) SELECT symbol,date,2000000,1000,'test',2 FROM prices;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockHoldingSharesPer','2330',d,level,jsonb_build_object('date',d::text,'HoldingSharesLevel',level,'unit',CASE WHEN level='total' THEN 10000000 WHEN level='more than 1,000,001' THEN CASE WHEN d='2026-10-30' THEN 2000000 ELSE 2500000 END ELSE 1000000 END,'people',10),3 FROM (VALUES('2026-10-30'::date),('2026-11-06'::date))x(d) CROSS JOIN unnest(ARRAY['400,001-600,000','600,001-800,000','800,001-1,000,000','more than 1,000,001','total'])level;`)
	cmp := func(field string, n float64) research.Condition {
		return research.Condition{Op: "gte", Left: research.Operand{Field: field}, Right: research.Operand{Value: n}}
	}
	d := research.DefaultScreen()
	d.Symbols = []string{"2330"}
	d.Condition = research.Condition{Op: "and", Children: []research.Condition{cmp("large_holder", .5), cmp("volume_ratio_pct", 1), cmp("foreign_net_lots5", 1000), {Op: "or", Children: []research.Condition{cmp("large_holder_change400", 2), cmp("large_holder_change1000", 2)}}}}
	d.Sort = research.Operand{Field: "large_holder1000"}
	code, run := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-runs", map[string]any{"date": "2026-11-10", "definition": d})
	if code != 202 {
		t.Fatal(code, run)
	}
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
	if e := (research.ScreenWorker{S: f.app.S}).Step(ctx, jid, rid); e != nil {
		t.Fatal(e)
	}
	code, result := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/screening-runs/%d/results/2330", rid), nil)
	if code != 200 || result["status"] != "matched" || result["sort_value"] != .25 {
		t.Fatal(code, result)
	}
	operands := result["operands"].([]any)
	info := operands[0].(map[string]any)["info"].(map[string]any)
	if info["stat_date"] != "2026-11-06" || info["publication_verified"] != false {
		t.Fatal(info)
	}
	code, chart := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/holders?end=2026-11-10", nil)
	weeks := chart["items"].([]any)
	if code != 200 || len(weeks) != 2 || weeks[1].(map[string]any)["ratio400"] != result["values"].(map[string]any)["large_holder"] {
		t.Fatal("chart/screen differ", chart, result)
	}
	legacy, e := research.LoadScreenVersion(ctx, f.app.S, d.Research(), research.Instrument{Symbol: "2330", Kind: "stock", Market: "twse"}, "2026-11-10", research.ChipEngineVersion)
	if e != nil || legacy.Daily[len(legacy.Daily)-1].Values["large_holder"] != nil {
		t.Fatal("old run changed", e)
	}
	if f.count(t, `SELECT count(*) FROM jobs WHERE kind<>'screening'`) != 0 {
		t.Fatal("screen downloaded upstream data")
	}
}
