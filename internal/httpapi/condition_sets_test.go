package httpapi

import (
	"context"
	"fmt"
	"testing"
	"time"
	"twstock/internal/research"
)

// A strategy with two condition sets, through the site: saved, published,
// previewed, and backtested by the worker. 1101 closes at 50 and enters by
// the first set, kept 4 days; 2330 closes at 200 and enters by the second,
// kept the second's 2.
func TestConditionSetsThroughTheSite(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1101','低價驗收','twse','stock','1962-02-09'),('2330','高價驗收','twse','stock','1994-09-05');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,'twse','test',1
		FROM instruments i CROSS JOIN calendar c CROSS JOIN LATERAL (SELECT CASE i.symbol WHEN '1101' THEN 50 ELSE 200 END::numeric v) x WHERE c.is_open;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-05-01','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	closes := func(op string, v float64) research.Condition {
		return research.Condition{Op: op, Left: research.Operand{Field: "close"}, Right: research.Operand{Value: v}}
	}
	two := 2
	d := research.DefaultDefinition()
	d.Markets, d.Symbols = []string{"twse"}, []string{"1101", "2330"}
	d.HoldDays, d.MaxPositions, d.Allocation = 4, 2, .4
	d.Sets = []research.ConditionSet{
		{Name: "低價", Entry: closes("lt", 60), Exit: closes("lt", 0)},
		{Name: "高價", Entry: closes("gt", 60), Exit: closes("lt", 0), HoldDays: &two},
	}
	code, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/strategies", map[string]any{"name": "兩套驗收", "definition": d})
	if code != 200 {
		t.Fatal(code, out)
	}
	sid := int64(out["id"].(float64))
	var entry string
	f.app.S.DB.QueryRow(ctx, `SELECT draft->'entry'->>'op' FROM strategies WHERE id=$1`, sid).Scan(&entry)
	if entry != "lt" {
		t.Fatal("the draft's entry is the first set's", entry)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"})
	sets, _ := out["sets"].([]any)
	if code != 200 || len(sets) != 2 {
		t.Fatal(code, out)
	}
	first, second := sets[0].(map[string]any), sets[1].(map[string]any)
	if first["name"] != "低價" || first["entry"].(map[string]any)["result"] != false || second["entry"].(map[string]any)["result"] != true || second["hold_days"] != 2. {
		t.Fatal(sets)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "POST", fmt.Sprintf("/strategies/%d/versions", sid), map[string]any{})
	if code != 201 {
		t.Fatal(code, out)
	}
	version := int64(out["id"].(float64))

	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	code, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/backtests", map[string]any{"version_id": version, "start": "2026-09-01", "end": "2026-10-30", "fill_missing": false})
	if code != 202 {
		t.Fatal(code, out)
	}
	rid, jid := int64(out["id"].(float64)), int64(out["job_id"].(float64))
	state := ""
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
		if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
			break
		}
	}
	var engine string
	f.app.S.DB.QueryRow(ctx, `SELECT engine_version FROM backtests WHERE id=$1`, rid).Scan(&engine)
	if state != "completed" || engine != research.EngineVersion {
		t.Fatal(state, engine)
	}
	code, analysis := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/backtests/%d/analysis", rid), nil)
	if code != 200 {
		t.Fatal(code, analysis)
	}
	trips, _ := analysis["round_trips"].([]any)
	seen := map[string]bool{}
	for _, x := range trips {
		trip := x.(map[string]any)
		symbol, set, name, held := trip["symbol"], trip["set"], trip["set_name"], trip["held_days"]
		if symbol == "1101" && (set != 0. || name != "低價" || held != 4.) || symbol == "2330" && (set != 1. || name != "高價" || held != 2.) {
			t.Fatal(trip)
		}
		seen[symbol.(string)] = true
	}
	summaries, _ := analysis["sets"].([]any)
	if !seen["1101"] || !seen["2330"] || len(summaries) != 2 {
		t.Fatal(len(trips), summaries)
	}
	if s := summaries[1].(map[string]any); s["name"] != "高價" || s["count"].(float64) < 1 || s["average_days"] != 2. {
		t.Fatal(s)
	}
}
