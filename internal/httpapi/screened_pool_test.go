package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"
	"twstock/internal/research"
)

// A strategy whose pool follows a 快速選股 template (research-v15), through
// the site: saved, previewed, published with the template pinned, checked,
// backtested by the worker. Each day's selection is the screening page's for
// the same template and days; a stock never selected is never bought though
// its entry holds; a stock the template cannot judge yet does not stop it.
//
// 1101 swings, selected on the days it closes above its 5-day average; 2330
// never moves, never selected; 2317 lists in the range, its first days
// unknown to the template.
func TestScreenedPoolBacktest(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1101','波動驗收','twse','stock','1962-02-09'),('2330','平盤驗收','twse','stock','1994-09-05'),('2317','新上市驗收','twse','stock','2026-09-15');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-03-02'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		CROSS JOIN LATERAL (SELECT CASE i.symbol WHEN '2330' THEN 50 ELSE round((100+10*sin(c.n/3.0+CASE i.symbol WHEN '2317' THEN 1 ELSE 0 END))::numeric,2) END v) x
		WHERE i.symbol<>'2317' OR c.date>='2026-09-15';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-03-02','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330','2317']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	request := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != want {
			t.Fatalf("%s %s: %d %v", method, path, code, data)
		}
		return data
	}
	sd := research.DefaultScreen()
	sd.Markets, sd.Symbols = []string{"twse"}, []string{"1101", "2330", "2317"}
	sd.Condition = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 5}}
	sd.Sort = research.Operand{Field: "close"}
	raw, _ := json.Marshal(sd)
	var screener int64
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO screeners(user_id,name,definition) SELECT min(id),'連動驗收',$1 FROM users RETURNING id`, raw).Scan(&screener); err != nil {
		t.Fatal(err)
	}
	d := research.DefaultDefinition()
	d.Markets = []string{"twse"}
	d.HoldDays, d.MaxPositions, d.Allocation = 3, 2, .4
	d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	d.Screen = &research.PoolScreen{ScreenerID: screener, Name: "連動驗收"}
	sid := int64(request("POST", "/strategies", map[string]any{"name": "連動選股驗收", "definition": d}, 200)["id"].(float64))
	// 試算 tells whether the template selects the stock that day.
	preview := request("POST", "/strategies/preview", map[string]any{"definition": d, "symbol": "2330", "date": "2026-10-20"}, 200)
	if pool, _ := preview["pool"].(map[string]any); pool["status"] != "unmatched" {
		t.Fatal("preview", preview["pool"])
	}
	version := int64(request("POST", fmt.Sprintf("/strategies/%d/versions", sid), map[string]any{}, 201)["id"].(float64))
	var pinned research.Definition
	var pinnedRaw []byte
	f.app.S.DB.QueryRow(ctx, `SELECT definition FROM strategy_versions WHERE id=$1`, version).Scan(&pinnedRaw)
	json.Unmarshal(pinnedRaw, &pinned)
	if pinned.Screen == nil || pinned.Screen.Definition == nil || pinned.Screen.Definition.Condition.Right.Period != 5 {
		t.Fatal("the version pins the template", string(pinnedRaw))
	}
	start, end := "2026-09-01", "2026-10-30"
	check := request("POST", "/backtests/preflight", map[string]any{"version_id": version, "start": start, "end": end}, 200)
	if check["screened"] != true || check["ready"] != true || check["days"].(float64) < 40 {
		t.Fatal("preflight", check)
	}

	worker, stopWorker := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stopWorker(); <-done }()
	run := request("POST", "/backtests", map[string]any{"version_id": version, "start": start, "end": end, "fill_missing": false}, 202)
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	state, message := "", ""
	for deadline := time.Now().Add(120 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		f.app.S.DB.QueryRow(ctx, `SELECT state,message FROM jobs WHERE id=$1`, jid).Scan(&state, &message)
		if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
			break
		}
	}
	if state != "completed" {
		t.Fatal(state, message)
	}

	// The screening page, the same template and days.
	screen := request("POST", "/screening-runs", map[string]any{"definition": sd, "start": start, "end": end}, 202)
	sr, sj := int64(screen["id"].(float64)), int64(screen["job_id"].(float64))
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, sj)
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, sj, sr); err != nil {
		t.Fatal(err)
	}
	byDay := func(q string, id int64) map[string]string {
		out := map[string]string{}
		rows, _ := f.app.S.DB.Query(ctx, q, id)
		for rows.Next() {
			var day, symbols string
			rows.Scan(&day, &symbols)
			out[day] = symbols
		}
		rows.Close()
		return out
	}
	page := byDay(`SELECT date::text,string_agg(symbol,',' ORDER BY symbol) FROM screening_results WHERE run_id=$1 AND status='matched' GROUP BY date`, sr)
	backtest := byDay(`SELECT d::text,string_agg(symbol,',' ORDER BY symbol) FROM backtest_screen_stocks, unnest(matched) d WHERE run_id=$1 GROUP BY d`, rid)
	if len(page) < 10 || fmt.Sprint(page) != fmt.Sprint(backtest) {
		t.Fatalf("the screening page %v\nthe backtest %v", page, backtest)
	}
	var unknown int
	f.app.S.DB.QueryRow(ctx, `SELECT cardinality(unknown) FROM backtest_screen_stocks WHERE run_id=$1 AND symbol='2317'`, rid).Scan(&unknown)
	if unknown == 0 {
		t.Fatal("2317's first days are unknown to the template")
	}

	// Bought only on a day selected; 2330 never, and never captured.
	trades, _ := f.app.S.DB.Query(ctx, `SELECT x->>'symbol',left(x->>'signal',10) FROM backtest_steps s, jsonb_array_elements(s.trades) x WHERE s.run_id=$1 AND x->>'side'='buy'`, rid)
	bought := 0
	for trades.Next() {
		var symbol, day string
		trades.Scan(&symbol, &day)
		var selected bool
		f.app.S.DB.QueryRow(ctx, `SELECT $3::date=ANY(matched) FROM backtest_screen_stocks WHERE run_id=$1 AND symbol=$2`, rid, symbol, day).Scan(&selected)
		if !selected {
			t.Fatal("bought on a day not selected", symbol, day)
		}
		bought++
	}
	trades.Close()
	var captured2330, stray int
	f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM backtest_bars WHERE run_id=$1 AND symbol='2330'`, rid).Scan(&captured2330)
	// Slimmed: a stock never bought keeps only its selected days.
	f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM backtest_bars b JOIN backtest_screen_stocks s ON s.run_id=b.run_id AND s.symbol=b.symbol
		WHERE b.run_id=$1 AND NOT (b.date=ANY(s.matched)) AND NOT EXISTS (SELECT 1 FROM backtest_steps t, jsonb_array_elements(t.trades) x WHERE t.run_id=$1 AND x->>'symbol'=b.symbol)`, rid).Scan(&stray)
	if bought == 0 || captured2330 != 0 || stray != 0 {
		t.Fatal(bought, captured2330, stray)
	}

	// 回測結果: the selection summed up, and a day's list.
	analysis := request("GET", fmt.Sprintf("/backtests/%d/analysis", rid), nil, 200)
	pool, _ := analysis["pool"].(map[string]any)
	if pool == nil || pool["name"] != "連動驗收" || pool["candidates"] != 2. || pool["bought"].(float64) < 1 || len(pool["series"].([]any)) != len(page)+int(pool["empty"].(float64)) {
		t.Fatal("pool", pool)
	}
	var day string
	f.app.S.DB.QueryRow(ctx, `SELECT left(x->>'signal',10) FROM backtest_steps s, jsonb_array_elements(s.trades) x WHERE s.run_id=$1 AND x->>'side'='buy' AND x->>'symbol'='1101' ORDER BY 1 LIMIT 1`, rid).Scan(&day)
	list := request("GET", fmt.Sprintf("/backtests/%d/pool?date=%s", rid, day), nil, 200)
	found := false
	for _, x := range list["matched"].([]any) {
		stock := x.(map[string]any)
		if stock["symbol"] == "1101" && stock["bought"] == true {
			found = true
		}
	}
	if !found || list["scope"] != 3. {
		t.Fatal("the day's list", day, list)
	}
	t.Logf("%d days selected on, %d purchases, pool %v", len(page), bought, pool["average"])

	comboBacktests(t, f, d, sid, rid, start, end)
}

// Publishing a linked strategy: a watchlist scope is fixed into the stocks
// watched then; a Pine template, an intraday strategy and another member's
// template are refused.
func TestScreenedPoolPublishRules(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1101','甲','twse','stock','1962-02-09'),('2330','乙','twse','stock','1994-09-05');
		INSERT INTO watchlists(user_id,symbol) SELECT min(id),'2330' FROM users;
		INSERT INTO users(username,password_hash,display_name,status,role) VALUES('pool_peer','unused','別的會員','active','member');`)
	request := func(method, path string, body any) (int, map[string]any) {
		t.Helper()
		return otpHTTP(t, f.client, f.srv.URL, method, path, body)
	}
	template := func(owner string, edit func(*research.ScreenDefinition)) int64 {
		sd := research.DefaultScreen()
		edit(&sd)
		raw, _ := json.Marshal(sd)
		var id int64
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO screeners(user_id,name,definition) SELECT id,'範本',$2 FROM users WHERE `+owner+` RETURNING id`, nil, raw).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	mine := "id=(SELECT min(id) FROM users) AND $1::int IS NULL"
	strategy := func(screener int64, edit func(*research.Definition)) (int, map[string]any) {
		d := research.DefaultDefinition()
		d.Screen = &research.PoolScreen{ScreenerID: screener, Name: "範本"}
		edit(&d)
		code, out := request("POST", "/strategies", map[string]any{"name": "連動", "definition": d})
		if code != 200 {
			return code, out
		}
		return request("POST", fmt.Sprintf("/strategies/%.0f/versions", out["id"]), map[string]any{})
	}
	watched := template(mine, func(sd *research.ScreenDefinition) { sd.WatchOnly = true })
	code, out := strategy(watched, func(*research.Definition) {})
	if code != 201 {
		t.Fatal(code, out)
	}
	var symbols, watchOnly string
	f.app.S.DB.QueryRow(ctx, `SELECT definition->'screen'->'definition'->>'symbols',definition->'screen'->'definition'->>'watch_only' FROM strategy_versions WHERE id=$1`, int64(out["id"].(float64))).Scan(&symbols, &watchOnly)
	if symbols != `["2330"]` || watchOnly != "false" {
		t.Fatal("the watchlist fixed into the version", symbols, watchOnly)
	}
	for _, c := range []struct {
		screener int64
		edit     func(*research.Definition)
		want     string
	}{
		{template(mine, func(sd *research.ScreenDefinition) {
			sd.Pine = &research.PineScreen{ScriptID: 1, Name: "腳本", Source: "//@version=6\nindicator(\"x\")", Timeframe: "1D", Bars: 500}
		}), func(*research.Definition) {}, "Pine 腳本選股範本不能連動策略"},
		{watched, func(d *research.Definition) { d.Type = "intraday" }, "連動快速選股只支援短線與波段策略"},
		{template("username='pool_peer' AND $1::int IS NULL", func(*research.ScreenDefinition) {}), func(*research.Definition) {}, "找不到策略連動的選股範本"},
	} {
		code, out := strategy(c.screener, c.edit)
		if code != 400 || !contains(fmt.Sprint(out["error"]), c.want) {
			t.Fatal(c.want, code, out)
		}
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
