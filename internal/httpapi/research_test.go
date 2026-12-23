package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"
	"twstock/internal/research"
	"twstock/internal/store"
)

func testResearchAPI(t *testing.T, s *store.Store, request testRequest) {
	ctx := context.Background()
	var originalRules string
	if e := s.DB.QueryRow(ctx, `SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id),'[]')::text FROM rules r`).Scan(&originalRules); e != nil {
		t.Fatal(e)
	}
	exec := func(q string) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market) VALUES('9796','research fixture','twse');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'research-test',d,true,'test' FROM generate_series('2026-07-01'::date,'2026-10-20','1 day')d;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT '9796',d,100,101,99,100,10000000,1000000000,'twse','test',1 FROM generate_series('2026-07-01'::date,'2026-10-20','1 day')d;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPriceLimit','9796',d,'test',jsonb_build_object('limit_up',110,'limit_down',90),1 FROM generate_series('2026-07-01'::date,'2026-10-20','1 day')d;`)
	exec(`INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT '9796',ds,'2026-07-01','2026-10-20','test','no_data' FROM unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice'])ds;`)
	d := research.DefaultDefinition()
	d.Symbols = []string{"9796"}
	d.Allocation = .5
	d.HoldDays = 2
	d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	code, out := request("GET", "/rule-fields", nil, false, "")
	if code != 200 || len(out["items"].([]any)) < 50 {
		t.Fatal(code, out)
	}
	code, _ = request("POST", "/strategies", map[string]any{"name": "test", "definition": d}, false, "")
	if code != 403 {
		t.Fatal("missing csrf", code)
	}
	code, out = request("POST", "/strategies", map[string]any{"name": "test", "definition": d}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	sid := int64(out["id"].(float64))
	code, out = request("POST", fmt.Sprintf("/strategies/%d/versions", sid), map[string]any{}, true, "")
	if code != 201 {
		t.Fatal(code, out)
	}
	vid := int64(out["id"].(float64))
	var preservedRules string
	if e := s.DB.QueryRow(ctx, `SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id),'[]')::text FROM rules r`).Scan(&preservedRules); e != nil {
		t.Fatal(e)
	}
	if originalRules != preservedRules {
		t.Fatal("publishing a research strategy changed legacy Excel SOP rules")
	}
	if _, e := s.DB.Exec(ctx, `UPDATE strategy_versions SET definition='{}' WHERE id=$1`, vid); e == nil {
		t.Fatal("published version mutated")
	}
	code, out = request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "9796", "date": "2026-10-20"}, true, "")
	if code != 200 || out["entry"].(map[string]any)["result"] != true {
		t.Fatal(code, out)
	}
	body := map[string]any{"version_id": vid, "start": "2026-10-16", "end": "2026-10-20", "fill_missing": false}
	code, out = request("POST", "/backtests/preflight", body, true, "")
	if code != 200 || out["ready"] != true {
		t.Fatal(code, out)
	}
	code, out = request("POST", "/backtests", body, true, "")
	if code != 202 {
		t.Fatal(code, out)
	}
	rid := int64(out["id"].(float64))
	jid := int64(out["job_id"].(float64))
	workerCtx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: s}).Run(workerCtx) }()
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(20 * time.Second)
	var state string
	for time.Now().Before(deadline) {
		s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
		if state == "completed" || state == "needs_input" || state == "completed_with_errors" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	code, out = request("GET", fmt.Sprintf("/backtests/%d", rid), nil, false, "")
	if state != "completed" || code != 200 {
		t.Fatal("worker did not complete", state, out)
	}
	code, out = request("GET", fmt.Sprintf("/backtests/%d/trades", rid), nil, false, "")
	if code != 200 || len(out["items"].([]any)) < 2 {
		t.Fatal(code, out)
	}
	first := out["items"].([]any)[0].(map[string]any)
	if first["key"] != "2026-10-17" || first["signal"] != "2026-10-16" {
		t.Fatal("same day fill", first)
	}
	before, _ := json.Marshal(out)
	exec(`UPDATE prices SET open=150,high=151,low=149,close=150,revision=2 WHERE symbol='9796';`)
	_, out = request("GET", fmt.Sprintf("/backtests/%d/trades", rid), nil, false, "")
	after, _ := json.Marshal(out)
	if string(before) != string(after) {
		t.Fatal("source revision changed immutable result")
	}
	code, _ = request("POST", fmt.Sprintf("/jobs/%d/control", jid), map[string]any{"action": "retry"}, true, "")
	if code != 409 {
		t.Fatal("completed run was reset", code)
	}
	exec(`INSERT INTO users(username,password_hash,status) VALUES('research-other','test-only','active');`)
	var owner, foreignID, foreignJob, foreignRun int64
	s.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='research-other'`).Scan(&owner)
	db, _ := json.Marshal(d)
	s.DB.QueryRow(ctx, `INSERT INTO strategies(user_id,name,draft) VALUES($1,'private',$2) RETURNING id`, owner, db).Scan(&foreignID)
	code, _ = request("PUT", fmt.Sprintf("/strategies/%d", foreignID), map[string]any{"name": "tamper", "definition": d}, true, "")
	if code != 404 {
		t.Fatal("draft ownership", code)
	}
	s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,created_by) VALUES('backtest',$1) RETURNING id`, owner).Scan(&foreignJob)
	s.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,job_id,start_date,end_date,engine_version) VALUES($1,$2,$3,'2026-10-16','2026-10-20','test') RETURNING id`, owner, vid, foreignJob).Scan(&foreignRun)
	// The administrator reads every member's backtest from the data center
	// (user, 2026-12-21); a member reads only their own and shared ones.
	code, out = request("GET", fmt.Sprintf("/backtests/%d", foreignRun), nil, false, "")
	if code != 200 || out["mine"] != false || out["owner"] != "research-other" {
		t.Fatal("administrator reads", code, out)
	}
	code, _ = request("POST", fmt.Sprintf("/backtests/%d/copy-strategy", foreignRun), nil, true, "")
	if code != 404 {
		t.Fatal("administrator copies a private version", code)
	}
	exec(`UPDATE users SET role='member' WHERE username='tester'`)
	code, _ = request("GET", fmt.Sprintf("/backtests/%d", foreignRun), nil, false, "")
	exec(`UPDATE users SET role='admin' WHERE username='tester'`)
	if code != 404 {
		t.Fatal("run ownership", code)
	}
	// The data center lists and controls every member's jobs for an administrator.
	code, _ = request("GET", fmt.Sprintf("/jobs/%d", foreignJob), nil, false, "")
	if code != 200 {
		t.Fatal("administrator job view", code)
	}
	code, _ = request("POST", fmt.Sprintf("/jobs/%d/control", foreignJob), map[string]any{"action": "pause"}, true, "")
	if code == 404 {
		t.Fatal("administrator job control", code)
	}
	exec(fmt.Sprintf(`UPDATE jobs SET state='paused' WHERE id=%d`, foreignJob))
	code, out = request("GET", "/jobs?kind=backtest&q=private", nil, false, "")
	if code != 200 || out["total"] != float64(0) {
		t.Fatal("job filter", code, out)
	}
	t.Run("before research-v20 publication evidence alone counts, for its revision", func(t *testing.T) {
		exec(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockFinancialStatements','9796','2026-06-30','EPS','{"type":"EPS","value":7}',1);`)
		inst := research.Instrument{Symbol: "9796", Market: "twse", Kind: "stock"}
		input, e := research.LoadVersion(ctx, s, d, inst, "2026-10-16", "2026-10-20", research.IntradayConditionsEngineVersion)
		if e != nil {
			t.Fatal(e)
		}
		if input.Daily[len(input.Daily)-1].Values["eps"] != nil {
			t.Fatal("report period was used as publication date")
		}
		exec(`INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision) VALUES('TaiwanStockFinancialStatements','9796','2026-06-30','EPS','2026-10-18T18:00:00+08:00','2026-10-19T09:00:00+08:00','https://mops.twse.com.tw/','{"test_fixture":true}',1);`)
		input, e = research.LoadVersion(ctx, s, d, inst, "2026-10-16", "2026-10-20", research.IntradayConditionsEngineVersion)
		if e != nil {
			t.Fatal(e)
		}
		for _, bar := range input.Daily {
			if bar.Date < "2026-10-19" && bar.Values["eps"] != nil {
				t.Fatal("future earnings leaked")
			}
			if bar.Date >= "2026-10-19" && bar.Values["eps"] != 7. {
				t.Fatal("verified earnings missing", bar.Date)
			}
		}
		exec(`UPDATE dataset_records SET revision=2,payload='{"type":"EPS","value":9}' WHERE symbol='9796' AND dataset='TaiwanStockFinancialStatements';`)
		input, e = research.LoadVersion(ctx, s, d, inst, "2026-10-16", "2026-10-20", research.IntradayConditionsEngineVersion)
		if e != nil {
			t.Fatal(e)
		}
		if input.Daily[len(input.Daily)-1].Values["eps"] != nil {
			t.Fatal("unverified revised earnings used")
		}
	})
}
