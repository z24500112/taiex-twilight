package httpapi

import (
	"context"
	"encoding/json"
	"testing"
	"twstock/internal/quality"
	"twstock/internal/store"
)

func testQualityAPI(t *testing.T, s *store.Store, request testRequest) {
	ctx := context.Background()
	exec := func(q string) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market) VALUES('9798','quality fixture','twse');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'quality-test',d,true,'test' FROM generate_series('2026-10-01'::date,'2026-10-20','1 day')d;
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT '9798',d,100000,'twse','test',1 FROM generate_series('2026-10-01'::date,'2026-10-20','1 day')d;
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT '9798',d,10000,0,15,'test',1 FROM generate_series('2026-10-01'::date,'2026-10-20','1 day')d;
 DELETE FROM broker_daily WHERE symbol='9798' AND date='2026-10-10';`)
	audit := func(want string) {
		t.Helper()
		if _, e := quality.Audit(ctx, s, "2026-10-20", []string{"9798"}); e != nil {
			t.Fatal(e)
		}
		code, out := request("GET", "/quality/issues/9798?date=2026-10-20", nil, false, "")
		if code != 200 || out["issue"].(map[string]any)["category"] != want {
			t.Fatal(code, out)
		}
	}
	audit("unresolved")
	start, resume := "2026-10-10", "2026-10-11"
	if e := quality.SaveEvent(ctx, s, quality.Event{Symbol: "9798", Kind: "suspension", Start: &start, Resume: &resume, Observed: "2026-10-20", Source: "test", Key: "stop", Reason: "test", Evidence: map[string]any{}}); e != nil {
		t.Fatal(e)
	}
	audit("suspended")
	exec(`INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES('9798','2026-10-10',10000,0,15,'test',2);`)
	audit("pending_recalculation")
	exec(`INSERT INTO signals(symbol,date,profile,rule_id,revision,list_signal,direction,status,missing,metrics,evidence) VALUES('9798','2026-10-20','finmind',(SELECT max(id) FROM rules),2,'none','neutral','complete','[]','{"m10":0.1,"m20":0.1}','{}');DELETE FROM analysis_refresh WHERE symbol='9798';`)
	audit("resolved")
	code, out := request("GET", "/quality/issues?date=2026-10-20&category=resolved&q=9798&page=999", nil, false, "")
	if code != 200 || out["total"] != float64(1) || out["page"] != float64(1) {
		t.Fatal(code, out)
	}
	var before, after int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM quality_checks WHERE symbol='9798'`).Scan(&before)
	audit("resolved")
	s.DB.QueryRow(ctx, `SELECT count(*) FROM quality_checks WHERE symbol='9798'`).Scan(&after)
	if before != after {
		t.Fatal("same audit duplicated history")
	}
	// A healthy date before the first actual gap must not count as a repair.
	exec(`INSERT INTO instruments(symbol,name,market) VALUES('9797','later gap fixture','twse');
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT '9797',date,volume,market,source,revision FROM prices WHERE symbol='9798';
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT '9797',date,top_buy,top_sell,top_k,source,revision FROM broker_daily WHERE symbol='9798';
 INSERT INTO quality_cases(symbol,first_date) VALUES('9797','2026-10-21');
 INSERT INTO signals(symbol,date,profile,rule_id,revision,list_signal,direction,status,missing,metrics,evidence) SELECT '9797',date,profile,rule_id,revision,list_signal,direction,status,missing,metrics,evidence FROM signals WHERE symbol='9798';
 DELETE FROM analysis_refresh WHERE symbol='9797';`)
	if n, e := quality.Audit(ctx, s, "2026-10-20", []string{"9797"}); e != nil || n != 0 {
		t.Fatal("healthy history before first gap was tracked", n, e)
	}
	// Old checks are retained as provenance, but filtered from public repair history.
	exec(`INSERT INTO quality_checks(symbol,date,category,result) VALUES('9797','2026-10-20','resolved','{}');`)
	code, out = request("GET", "/quality/issues?date=2026-10-20&q=9797", nil, false, "")
	if code != 200 || out["total"] != float64(0) {
		t.Fatal("pre-gap date counted as repaired", code, out)
	}
	code, out = request("GET", "/quality/issues/9797?date=2026-10-20", nil, false, "")
	if code != 200 || out["issue"] != nil || len(out["history"].([]any)) != 0 {
		t.Fatal("pre-gap repair leaked into details", code, out)
	}
	// A source retraction revokes derived zero-trade evidence and queues another audit.
	exec(`DELETE FROM broker_daily WHERE symbol='9798' AND date='2026-10-15';
 UPDATE prices SET volume=0,amount=0,source='finmind' WHERE symbol='9798' AND date='2026-10-15';
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','9798','2026-10-15','[{"stock_id":"9798","date":"2026-10-15","Trading_Volume":0,"Trading_money":0,"Trading_turnover":0}]',3);`)
	audit("pending_recalculation")
	exec(`DELETE FROM quality_refresh WHERE symbol='9798';DELETE FROM raw_data WHERE symbol='9798';`)
	audit("unresolved")
	var queued bool
	s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM quality_refresh WHERE symbol='9798')`).Scan(&queued)
	if !queued {
		t.Fatal("evidence withdrawal did not queue audit")
	}
	// A market transfer event must not terminate a stock which has later actual trading.
	end := "2026-10-01"
	if e := quality.SaveEvent(ctx, s, quality.Event{Symbol: "9798", Kind: "delisting", Start: &end, Observed: "2026-10-20", Source: "test", Key: "transfer", Reason: "market transfer", Evidence: map[string]any{}}); e != nil {
		t.Fatal(e)
	}
	var delisted *string
	s.DB.QueryRow(ctx, `SELECT delisted_on::text FROM instruments WHERE symbol='9798'`).Scan(&delisted)
	if delisted != nil {
		t.Fatal("later traded stock incorrectly terminated")
	}
	exec(`INSERT INTO institutional(symbol,date,trust_buy,trust_sell,foreign_buy,foreign_sell,source,revision) SELECT '9798',d,1100,100,100,2100,'test',3 FROM generate_series('2026-10-16'::date,'2026-10-20','1 day')d;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('9798','2026-10-01',1000000,'test',3),('9798','2026-10-21',2000000,'test',4);`)
	code, out = request("GET", "/indicators/9798?date=2026-10-20", nil, false, "")
	if code != 200 || out["trust_ratio"] != .005 || out["foreign_ratio"] != -.01 || out["issued_shares"] != float64(1000000) {
		t.Fatal(code, out)
	}
	exec(`UPDATE institutional SET trust_sell=NULL WHERE symbol='9798' AND date='2026-10-17'`)
	code, out = request("GET", "/indicators/9798?date=2026-10-20", nil, false, "")
	if code != 200 || out["trust_ratio"] != nil || out["foreign_ratio"] != -.01 {
		t.Fatal(code, out)
	}
	// A selected trading day can have sampled candles before either daily feed arrives.
	code, out = request("GET", "/indicators/9798?date=2026-10-21&exact=true", nil, false, "")
	if code != 200 || out["foreign_ratio"] != nil || out["foreign_net_shares"] != nil {
		t.Fatal("prior five-day total shown for a missing selected date", code, out)
	}
	missing := out["foreign_missing"].([]any)
	if len(missing) != 1 || missing[0] != "2026-10-21" {
		t.Fatal("missing selected date", out)
	}
	for _, tc := range []struct {
		query string
		want  int
	}{
		{"date=2026-10-20&exact=true", 1},
		{"date=2026-10-21&exact=true", 0},
		{"date=2026-10-21", 1},
	} {
		code, out = request("GET", "/signals/9798?"+tc.query, nil, false, "")
		if code != 200 || len(out["items"].([]any)) != tc.want {
			t.Fatal(tc.query, code, out)
		}
	}
	prefs := defaultChartPrefs()
	prefs.BollPeriod = 25
	prefs.HornLookback = 120
	code, _ = request("PUT", "/preferences/chart-indicators", map[string]any{"timeframe": "day", "value": prefs}, false, "")
	if code != 403 {
		t.Fatal("CSRF", code)
	}
	code, out = request("PUT", "/preferences/chart-indicators", map[string]any{"timeframe": "day", "value": prefs}, true, "")
	if code != 200 {
		t.Fatal(code, out)
	}
	code, out = request("GET", "/preferences/chart-indicators", nil, false, "")
	items := out["items"].(map[string]any)
	day, five := items["day"].(map[string]any), items["5"].(map[string]any)
	if code != 200 || day["bollPeriod"] != float64(25) || five["bollPeriod"] != float64(20) || day["hornLookback"] != float64(120) || five["hornLookback"] != float64(60) {
		t.Fatal(code, out)
	}
	exec(`UPDATE user_chart_preferences SET value=value-'hornLookback' WHERE timeframe='day'`)
	code, out = request("GET", "/preferences/chart-indicators", nil, false, "")
	if code != 200 || out["items"].(map[string]any)["day"].(map[string]any)["hornLookback"] != float64(60) {
		t.Fatal("default lookback on older saved preferences", code, out)
	}
	// The 散戶持股比例 panel is on for preferences saved before it, whether
	// read back or sent again by an older page; a member can turn it off.
	if out["items"].(map[string]any)["day"].(map[string]any)["showRetail"] != true {
		t.Fatal("retail panel on older saved preferences", out)
	}
	older := map[string]any{}
	b, _ := json.Marshal(prefs)
	json.Unmarshal(b, &older)
	delete(older, "showRetail")
	if code, out = request("PUT", "/preferences/chart-indicators", map[string]any{"timeframe": "day", "value": older}, true, ""); code != 200 || out["value"].(map[string]any)["showRetail"] != true {
		t.Fatal("an older page turned the retail panel off", code, out)
	}
	off := prefs
	off.ShowRetail = false
	if code, out = request("PUT", "/preferences/chart-indicators", map[string]any{"timeframe": "day", "value": off}, true, ""); code != 200 || out["value"].(map[string]any)["showRetail"] != false {
		t.Fatal("turning the retail panel off", code, out)
	}
	invalid := prefs
	invalid.HornLookback = 90
	code, _ = request("PUT", "/preferences/chart-indicators", map[string]any{"timeframe": "day", "value": invalid}, true, "")
	if code != 400 {
		t.Fatal("accepted unsupported lookback", code)
	}
	exec(`INSERT INTO users(username,password_hash,status) VALUES('preference-isolation','unused-test-only','active');
 INSERT INTO user_chart_preferences(user_id,timeframe,value) SELECT id,'day','{"bollPeriod":99}' FROM users WHERE username='preference-isolation';`)
	code, out = request("GET", "/preferences/chart-indicators", nil, false, "")
	if code != 200 || out["items"].(map[string]any)["day"].(map[string]any)["bollPeriod"] != float64(25) {
		t.Fatal("preferences leaked between users", out)
	}
	prefs.MACDFast = 100
	code, _ = request("PUT", "/preferences/chart-indicators", map[string]any{"timeframe": "day", "value": prefs}, true, "")
	if code != 400 {
		t.Fatal(code)
	}
	code, out = request("POST", "/jobs", map[string]any{"kind": "quality_audit", "params": map[string]any{"end": "2026-10-20"}}, true, "")
	if code != 202 {
		t.Fatal(code, out)
	}
}
