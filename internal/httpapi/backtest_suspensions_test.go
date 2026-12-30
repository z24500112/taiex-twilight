package httpapi

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
	"twstock/internal/research"
)

// The backtest's preflight lists its stocks' trading suspensions once each,
// and says what the backtest does on those days under its engine version.
func TestBacktestPreflightListsSuspensions(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('6173','停牌驗收','tpex','stock','2002-04-19'),('6174','正常驗收','tpex','stock','2002-04-19');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-09-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,100,101,99,100,1000,100000,'tpex','test',1 FROM instruments i CROSS JOIN calendar c
		WHERE c.is_open AND i.symbol IN ('6173','6174') AND NOT (i.symbol='6173' AND c.date BETWEEN '2026-10-07' AND '2026-10-16');
		INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason) VALUES
		('6173','suspension','2026-10-07','2026-10-19','2026-10-06','tpex-reduction','reduction','減資換發股票停止買賣'),
		('6173','suspension','2026-10-07','2026-10-19','2026-10-06','verified-audit','audit','減資換發股票停止買賣'),
		('6174','suspension','2026-06-01','2026-06-03','2026-05-30','test','old','long before the range')`)
	d := research.DefaultDefinition()
	d.Markets = []string{"tpex"}
	d.Symbols = []string{"6173", "6174"}
	for _, c := range []struct {
		version, rule string
	}{{research.EngineVersion, "不進場"}, {research.P2HornEngineVersion, "回測會停止"}} {
		pf, err := research.InspectVersion(context.Background(), f.app.S, d, "2026-10-01", "2026-10-30", c.version)
		if err != nil {
			t.Fatal(err)
		}
		if len(pf.Suspensions) != 1 || pf.Suspensions[0]["symbol"] != "6173" || pf.Suspensions[0]["resume"] != "2026-10-19" {
			t.Fatal(c.version, pf.Suspensions)
		}
		warning := pf.Warnings[len(pf.Warnings)-1]
		if !strings.Contains(warning, "6173 停牌驗收 2026-10-07 起停止買賣、2026-10-19 復牌（減資換發股票停止買賣）") || !strings.Contains(warning, c.rule) {
			t.Fatal(c.version, warning)
		}
	}
}

// The backtest worker, snapshot to result: under research-v9 a stock that
// resumes from a suspension is not entered while its conditions have no
// value, and the backtest completes; under research-v8 it stops that day.
func TestBacktestGoesOnPastASuspension(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('6173','停牌驗收','tpex','stock','2002-04-19'),('6174','正常驗收','tpex','stock','2002-04-19');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,100+n%7,102+n%7,99+n%7,101+n%7,10000000,1000000000,'tpex','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		WHERE i.symbol IN ('6173','6174') AND NOT (i.symbol='6173' AND c.date BETWEEN '2026-10-07' AND '2026-10-16');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-05-01','2026-10-30','test','no_data'
		FROM unnest(ARRAY['6173','6174']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;
		INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason)
		VALUES('6173','suspension','2026-10-07','2026-10-19','2026-10-06','test','reduction','減資換發股票停止買賣');`)
	d := research.DefaultDefinition()
	d.Markets = []string{"tpex"}
	d.Symbols = []string{"6173", "6174"}
	d.HoldDays = 1000
	d.Entry = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "gte", Left: research.Operand{Field: "boll_position"}, Right: research.Operand{Value: -1e9}},
		{Op: "gt", Left: research.Operand{Field: "ma20_slope"}, Right: research.Operand{Value: -1e9}}}}
	d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "ma20_slope"}, Right: research.Operand{Value: 1e9}}
	var version int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'停牌驗收',$1 FROM users RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id`, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	var rid int64
	run := func(engine string) (state string, codes map[string]int) {
		t.Helper()
		var jid int64
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
			SELECT min(id),$1,'2026-09-01','2026-10-30',$2 FROM users RETURNING id`, version, engine).Scan(&rid); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
			jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start','2026-09-01','end','2026-10-30'),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
		f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
		for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
			if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
				break
			}
		}
		codes = map[string]int{}
		rows, _ := f.app.S.DB.Query(ctx, `SELECT d->>'code' FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d WHERE s.run_id=$1 AND d->>'symbol'='6173'`, rid)
		for rows.Next() {
			var code string
			rows.Scan(&code)
			codes[code]++
		}
		rows.Close()
		return state, codes
	}
	if state, codes := run(research.P2HornEngineVersion); state != "completed_with_errors" || codes["unknown_condition"] != 1 {
		t.Fatal("research-v8", state, codes)
	}
	state, codes := run(research.EngineVersion)
	if state != "completed" || codes["suspension_entry"] == 0 || codes["unknown_condition"] != 0 || codes["unknown_exit"] != 0 {
		t.Fatal("research-v9", state, codes)
	}

	// 回測結果's analysis of the run: its days, its round trips as the
	// performance counted them, the skipped days among the diagnostics.
	code, analysis := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/backtests/%d/analysis", rid), nil)
	if code != 200 {
		t.Fatal(code, analysis)
	}
	var days, closed int
	f.app.S.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM backtest_steps WHERE run_id=$1),(result->'performance'->>'closed_trades')::int FROM backtests WHERE id=$1`, rid).Scan(&days, &closed)
	trades := analysis["trades"].(map[string]any)
	if len(analysis["series"].([]any)) != days || len(analysis["round_trips"].([]any)) != closed || int(trades["closed"].(float64)) != closed {
		t.Fatal(days, closed, trades)
	}
	found := false
	for _, d := range analysis["diagnostics"].([]any) {
		found = found || d.(map[string]any)["code"] == "suspension_entry"
	}
	if !found {
		t.Fatal(analysis["diagnostics"])
	}
	// One trade by its stock and time, for a round trip's evidence.
	if closed > 0 {
		trip := analysis["round_trips"].([]any)[0].(map[string]any)
		code, one := otpHTTP(t, f.client, f.srv.URL, "GET", fmt.Sprintf("/backtests/%d/trades?symbol=%s&key=%s", rid, trip["symbol"], trip["entry"]), nil)
		if items, _ := one["items"].([]any); code != 200 || len(items) != 1 || items[0].(map[string]any)["side"] != "buy" {
			t.Fatal(code, one)
		}
	}
	if code, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/backtests/999999/analysis", nil); code != 404 {
		t.Fatal("another member's or a missing backtest", code)
	}
}

// The preflight's corporate actions: a stock's dividends count only its own
// coverage, splits and capital reductions the market's as well. Asked again
// and again, as a waiting backtest does, it answers the same.
func TestPreflightCorporateActionCoverage(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('6173','甲','tpex','stock','2002-04-19'),('6174','乙','tpex','stock','2002-04-19');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-09-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,100,101,99,100,1000,100000,'tpex','test',1 FROM instruments i CROSS JOIN calendar c WHERE c.is_open AND i.symbol IN ('6173','6174');
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) VALUES
		('6173','TaiwanStockDividend','2026-09-01','2026-10-30','test','fetched'),
		('','TaiwanStockDividend','2026-09-01','2026-10-30','test','fetched'),
		('','TaiwanStockSplitPrice','2026-09-01','2026-10-30','test','no_data'),
		('6173','TaiwanStockCapitalReductionReferencePrice','2026-09-01','2026-10-30','test','no_data'),
		('','TaiwanStockCapitalReductionReferencePrice','2026-10-01','2026-10-30','test','no_data')`)
	d := research.DefaultDefinition()
	d.Markets = []string{"tpex"}
	d.Symbols = []string{"6173", "6174"}
	for range 7 {
		pf, err := research.InspectVersion(context.Background(), f.app.S, d, "2026-10-01", "2026-10-30", research.EngineVersion)
		if err != nil {
			t.Fatal(err)
		}
		missing := []string{}
		for _, m := range pf.Missing {
			if m.Dataset != "TaiwanStockPriceLimit" {
				missing = append(missing, m.Symbol+" "+m.Dataset)
			}
		}
		if fmt.Sprint(missing) != "[6174 TaiwanStockDividend]" {
			t.Fatal(missing)
		}
	}
}

// The backtest worker over a day without regular-session trades (odd lots
// only, its prices 0): research-v9 stops on it, research-v10 does not trade
// that day nor enter while its conditions read back over it, and completes.
func TestBacktestGoesOnPastAnUntradedDay(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('6442','無成交驗收','twse','stock','2015-07-14');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT '6442',c.date,100+n%7,102+n%7,99+n%7,101+n%7,10000000,1000000000,'twse','test',1
		FROM (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c;
		UPDATE prices SET open=0,high=0,low=0,close=0,volume=450,amount=16014 WHERE symbol='6442' AND date='2026-10-07';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT '6442',ds,'2026-05-01','2026-10-30','test','no_data'
		FROM unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	d := research.DefaultDefinition()
	d.Markets = []string{"twse"}
	d.Symbols = []string{"6442"}
	d.HoldDays = 3
	d.Entry = research.Condition{Op: "gte", Left: research.Operand{Field: "boll_position"}, Right: research.Operand{Value: -1e9}}
	d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "ma20_slope"}, Right: research.Operand{Value: 1e9}}
	var version int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'無成交驗收',$1 FROM users RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id`, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	pf, err := research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-10-30", research.EngineVersion)
	if err != nil || len(pf.Untraded) != 1 || pf.Untraded[0]["symbol"] != "6442" || !strings.Contains(strings.Join(pf.Warnings, "\n"), "一般交易時段無成交") {
		t.Fatal("preflight", err, pf.Untraded, pf.Warnings)
	}
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	run := func(engine string) (state string, codes map[string]int) {
		t.Helper()
		var rid, jid int64
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
			SELECT min(id),$1,'2026-09-01','2026-10-30',$2 FROM users RETURNING id`, version, engine).Scan(&rid); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
			jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start','2026-09-01','end','2026-10-30'),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
		f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
		for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
			if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
				break
			}
		}
		codes = map[string]int{}
		rows, _ := f.app.S.DB.Query(ctx, `SELECT d->>'code' FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d WHERE s.run_id=$1`, rid)
		for rows.Next() {
			var code string
			rows.Scan(&code)
			codes[code]++
		}
		rows.Close()
		return state, codes
	}
	if state, codes := run(research.SuspensionEngineVersion); state != "completed_with_errors" || codes["daily_gap"] != 1 {
		t.Fatal("research-v9", state, codes)
	}
	state, codes := run(research.EngineVersion)
	if state != "completed" || codes["untraded_day"] != 1 || codes["suspension_entry"]+codes["suspension_exit"] == 0 || codes["daily_gap"] != 0 || codes["unknown_condition"] != 0 || codes["unknown_exit"] != 0 {
		t.Fatal("research-v10", state, codes)
	}
}

// The backtest worker over a held stock's stock dividend: research-v10 stops
// on it, research-v11 adds its shares and completes.
func TestBacktestAppliesAStockDividend(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1815','配股驗收','tpex','stock','2002-04-19');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT '1815',c.date,50,51,49.5,50,10000000,500000000,'tpex','test',1 FROM calendar c WHERE c.is_open;
		UPDATE prices SET open=48.5,high=49,low=48,close=48.5 WHERE symbol='1815' AND date>='2026-10-07';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',CASE WHEN date='2026-10-07' THEN '{"limit_up":53.3,"limit_down":43.7}'::jsonb ELSE '{"limit_up":1000,"limit_down":1}'::jsonb END,1 FROM prices;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockDividend','1815','2026-10-07','test',
			'{"StockEarningsDistribution":0.3,"StockStatutorySurplus":0,"StockExDividendTradingDate":"2026-10-07","CashEarningsDistribution":0,"CashExDividendTradingDate":""}',1);
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT '1815',ds,'2026-05-01','2026-10-30','test','fetched'
		FROM unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	d := research.DefaultDefinition()
	d.Markets = []string{"tpex"}
	d.Symbols = []string{"1815"}
	d.HoldDays = 1000
	d.Entry = research.Condition{Op: "gte", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	var version int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'配股驗收',$1 FROM users RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id`, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	run := func(engine string) (state string, codes map[string]int, shares float64) {
		t.Helper()
		var rid, jid int64
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
			SELECT min(id),$1,'2026-09-01','2026-10-30',$2 FROM users RETURNING id`, version, engine).Scan(&rid); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
			jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start','2026-09-01','end','2026-10-30'),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
		f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
		for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
			if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
				break
			}
		}
		codes = map[string]int{}
		rows, _ := f.app.S.DB.Query(ctx, `SELECT d->>'code' FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d WHERE s.run_id=$1`, rid)
		for rows.Next() {
			var code string
			rows.Scan(&code)
			codes[code]++
		}
		rows.Close()
		f.app.S.DB.QueryRow(ctx, `SELECT COALESCE((checkpoint->'positions'->'1815'->>'shares')::float8,0) FROM backtests WHERE id=$1`, rid).Scan(&shares)
		return state, codes, shares
	}
	if state, codes, _ := run(research.UntradedEngineVersion); state != "completed_with_errors" || codes["corporate_action"] != 1 {
		t.Fatal("research-v10", state, codes)
	}
	state, codes, shares := run(research.EngineVersion)
	if state != "completed" || codes["corporate_action_applied"] != 1 || codes["corporate_action"] != 0 || int(shares)%1000 != 30 {
		var msgs []string
		rows, _ := f.app.S.DB.Query(ctx, `SELECT d->>'message' FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d, backtests b WHERE b.id=s.run_id AND b.engine_version=$1 AND d->>'code' LIKE 'corporate%'`, research.EngineVersion)
		for rows.Next() {
			var m string
			rows.Scan(&m)
			msgs = append(msgs, m)
		}
		rows.Close()
		t.Fatal("research-v11", state, codes, shares, msgs)
	}

	// The same dividend on a par of 5 since May, as 8932's of 2025-09-08: 60
	// shares for each 1,000 and a reference price of 47.17. research-v22 took
	// the par for 10 and stopped; research-v23 reads it off the change.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockSplitPrice','1815','2026-05-20','test',
			'{"date":"2026-05-20","type":"面額變更","before_price":100,"after_price":50}',1);
		UPDATE dataset_records SET payload='{"limit_up":51.8,"limit_down":42.5}' WHERE dataset='TaiwanStockPriceLimit' AND symbol='1815' AND date='2026-10-07'`)
	if state, codes, _ := run(research.OddLotDaysEngineVersion); state != "completed_with_errors" || codes["corporate_action"] != 1 {
		t.Fatal("research-v22", state, codes)
	}
	if state, codes, shares := run(research.EngineVersion); state != "completed" || codes["corporate_action_applied"] != 1 || codes["corporate_action"] != 0 || int(shares)%1000 != 60 {
		t.Fatal("research-v23", state, codes, shares)
	}

	// Another one, ex on a day a typhoon closed the market, as 4743's of
	// 2024-07-25: the provider's limits of the next day are those of the close
	// before (48.5), the exchange's result of the ex-day has the right ones.
	f.sql(t, `DELETE FROM prices WHERE symbol='1815' AND date='2026-10-14';
		UPDATE calendar SET is_open=false WHERE date='2026-10-14';
		UPDATE dataset_records SET payload='{"limit_up":53.3,"limit_down":43.7,"reference_price":48.5}' WHERE dataset='TaiwanStockPriceLimit' AND symbol='1815' AND date='2026-10-15';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockDividend','1815','2026-10-20','test',
			'{"StockEarningsDistribution":0.5,"StockStatutorySurplus":0,"StockExDividendTradingDate":"2026-10-14","CashEarningsDistribution":0,"CashExDividendTradingDate":""}',1),
			('TaiwanStockDividendResult','1815','2026-10-14','test','{"date":"2026-10-14","before_price":48.5,"after_price":44.09,"reference_price":44.09,"max_price":48.5,"min_price":39.7}',1)`)
	if state, codes, shares := run(research.EngineVersion); state != "completed" || codes["corporate_action_applied"] != 2 || codes["corporate_action"] != 0 || int(shares)%1000 != 166 {
		t.Fatal("an ex-day of a closed market", state, codes, shares)
	}
}

// The backtest worker over conditions that read back past days without a price
// of which the site has no record: 1618 stopped trading for a reduction, 3447
// has no prices before its first day, and 1472's row of a day says that
// nothing traded. research-v22 stops on each, research-v23 goes on.
func TestBacktestGoesOnPastAnUnrecordedPause(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('1618','減資驗收','twse','stock'),('3447','首日驗收','twse','stock'),('1472','無成交驗收','twse','stock');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-01-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,50+n%5,51+n%5,49+n%5,50+n%5,10000000,500000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		WHERE i.symbol IN ('1618','3447','1472') AND NOT (i.symbol='1618' AND c.date BETWEEN '2026-08-12' AND '2026-08-19') AND NOT (i.symbol='3447' AND c.date<'2026-07-20');
		UPDATE prices SET open=0,high=0,low=0,close=0,volume=0,amount=0 WHERE symbol='1472' AND date='2026-10-08';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockCapitalReductionReferencePrice','1618','2026-08-20','test',
			'{"date":"2026-08-20","ReasonforCapitalReduction":"Cash refund","ClosingPriceonTheLastTradingDay":50,"PostReductionReferencePrice":54.44,"OpeningReferencePrice":54.4}',1);
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-01-01','2026-10-30','test','fetched'
		FROM unnest(ARRAY['1618','3447','1472']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	run := func(symbol, engine string) (state string, codes map[string]int) {
		t.Helper()
		d := research.DefaultDefinition()
		d.Markets, d.Symbols, d.HoldDays = []string{"twse"}, []string{symbol}, 1000
		d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
		d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "sma", Period: 60}, Right: research.Operand{Value: 0.}}
		var rid, jid int64
		if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'未記錄停牌驗收 '||$2||$3,$1 FROM users RETURNING id,user_id),
			v AS (INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id)
			INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version) SELECT s.user_id,v.id,'2026-09-01','2026-10-30',$3 FROM s,v RETURNING id`, d, symbol, engine).Scan(&rid); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
			jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start','2026-09-01','end','2026-10-30'),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
		f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
		for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
			if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
				break
			}
		}
		codes = map[string]int{}
		rows, _ := f.app.S.DB.Query(ctx, `SELECT d->>'code' FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d WHERE s.run_id=$1`, rid)
		for rows.Next() {
			var code string
			rows.Scan(&code)
			codes[code]++
		}
		rows.Close()
		return state, codes
	}
	for _, c := range []struct{ symbol, stop, past string }{{"1618", "unknown_exit", "suspension_exit"}, {"3447", "unknown_exit", "suspension_exit"}, {"1472", "daily_gap", "untraded_day"}} {
		if state, codes := run(c.symbol, research.OddLotDaysEngineVersion); state != "completed_with_errors" || codes[c.stop] != 1 {
			t.Error(c.symbol, "research-v22", state, codes)
		}
		if state, codes := run(c.symbol, research.EngineVersion); state != "completed" || codes[c.past] == 0 || codes["unknown_exit"]+codes["unknown_condition"]+codes["daily_gap"] != 0 {
			t.Error(c.symbol, "research-v23", state, codes)
		}
	}
}

// The backtest worker over a stock listed within its range, with no prices
// before: research-v11 stops on its first day, research-v12 does not enter
// it while its bars are fewer than the conditions read back, then does.
func TestBacktestWaitsOutANewListing(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('3715','上市驗收','twse','stock','2026-09-15'),('2330','既有驗收','twse','stock','1994-09-05'),('7734','興櫃驗收','twse','stock','2026-09-15');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-12-11','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,50+n%7,51+n%7,49+n%7,50+n%7,10000000,500000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		WHERE i.symbol='2330' OR c.date>='2026-09-15';
		UPDATE prices SET market='emerging' WHERE symbol='7734' AND date<'2026-10-20';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices WHERE market<>'emerging';
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-05-01','2026-12-11','test','no_data'
		FROM unnest(ARRAY['3715','2330','7734']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	d := research.DefaultDefinition()
	d.Markets = []string{"twse"}
	d.Symbols = []string{"3715", "2330", "7734"}
	d.HoldDays = 3
	d.Entry = research.Condition{Op: "gte", Left: research.Operand{Field: "boll_position"}, Right: research.Operand{Value: -1e9}}
	d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "ma20_slope"}, Right: research.Operand{Value: 1e9}}
	var version int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'上市驗收',$1 FROM users RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id`, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	pf, err := research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-12-11", research.EngineVersion)
	if err != nil || len(pf.Listings) != 1 || pf.Listings[0]["symbol"] != "3715" || !strings.Contains(strings.Join(pf.Warnings, "\n"), "期間內上市") {
		t.Fatal("preflight", err, pf.Listings, pf.Warnings)
	}
	// 7734's days on the emerging market have no price limits, and need none:
	// the backtest does not trade there. A listed day without them is missing.
	if !pf.Ready {
		t.Fatal("emerging days without price limits", pf.Missing)
	}
	f.sql(t, `DELETE FROM dataset_records WHERE symbol='7734' AND date='2026-10-20'`)
	if pf, err = research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-12-11", research.EngineVersion); err != nil || len(pf.Missing) != 1 || pf.Missing[0].Symbol != "7734" || pf.Missing[0].Start != "2026-10-20" || pf.Missing[0].Count != 1 {
		t.Fatal("a listed day without price limits", err, pf.Missing)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceLimit','7734','2026-10-20','test','{"limit_up":1000,"limit_down":1}',1)`)
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	run := func(engine string) (state string, codes map[string]int, bought int) {
		t.Helper()
		var rid, jid int64
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
			SELECT min(id),$1,'2026-09-01','2026-12-11',$2 FROM users RETURNING id`, version, engine).Scan(&rid); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
			jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start','2026-09-01','end','2026-12-11'),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
		f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
		for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
			if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
				break
			}
		}
		codes = map[string]int{}
		rows, _ := f.app.S.DB.Query(ctx, `SELECT d->>'code' FROM backtest_steps s, jsonb_array_elements(s.diagnostics) d WHERE s.run_id=$1 AND d->>'symbol'='3715'`, rid)
		for rows.Next() {
			var code string
			rows.Scan(&code)
			codes[code]++
		}
		rows.Close()
		f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM backtest_steps s, jsonb_array_elements(s.trades) t WHERE s.run_id=$1 AND t->>'symbol'='3715' AND t->>'side'='buy'`, rid).Scan(&bought)
		return state, codes, bought
	}
	if state, codes, _ := run(research.CorporateEngineVersion); state != "completed_with_errors" || codes["unknown_condition"] != 1 {
		t.Fatal("research-v11", state, codes)
	}
	state, codes, bought := run(research.EngineVersion)
	if state != "completed" || codes["listing_entry"] == 0 || codes["unknown_condition"] != 0 || codes["suspension_entry"] != 0 || bought == 0 {
		t.Fatal("research-v12", state, codes, bought)
	}

	// Conditions on figures no source has for a stock on the emerging market:
	// 7734's days there are not asked for, and it is not entered on the days
	// after its listing whose five-day figure counts them. A listed day without
	// its figures is missing.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPER',symbol,date,'test','{"PER":12,"PBR":1,"dividend_yield":2}',1 FROM prices WHERE market<>'emerging';
		INSERT INTO shares(symbol,date,issued,source,revision) SELECT symbol,'2026-05-01',100000000,'test',1 FROM instruments;
		INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) SELECT symbol,date,5000,1000,0,0,0,0,'test',1 FROM prices WHERE market<>'emerging'`)
	d.Symbols, d.HoldDays = []string{"7734"}, 3
	d.Entry = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "gt", Left: research.Operand{Field: "per"}, Right: research.Operand{Value: 0.}},
		{Op: "gt", Left: research.Operand{Field: "foreign_net_lots5"}, Right: research.Operand{Value: 0.}}}}
	d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "foreign_net_lots5"}, Right: research.Operand{Value: 0.}}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,2,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if pf, err = research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-12-11", research.EngineVersion); err != nil || !pf.Ready {
		t.Fatal("emerging days without figures", err, pf.Missing)
	}
	if state, _, _ := run(research.EngineVersion); state != "completed" {
		t.Fatal("a stock listed from the emerging market", state)
	}
	var first string
	f.app.S.DB.QueryRow(ctx, `SELECT min(t->>'signal') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1 AND t->>'side'='buy'`, version).Scan(&first)
	if first != "2026-10-26" {
		t.Fatal("the first day with five listed days before it is 2026-10-26", first)
	}
	f.sql(t, `DELETE FROM institutional WHERE symbol='7734' AND date='2026-11-10'; DELETE FROM dataset_records WHERE dataset='TaiwanStockPER' AND symbol='7734' AND date='2026-11-11'`)
	if pf, err = research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-12-11", research.EngineVersion); err != nil || len(pf.Missing) != 2 {
		t.Fatal("listed days without figures", err, pf.Missing)
	}

	// 7734 has no margin trading before 2026-11-02: the exchanges' lists leave
	// it out, and its balances of those days are 0. A day they have it and the
	// site does not is missing, as is one whose lists are not known.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarginPurchaseShortSale',symbol,date,'0','{"MarginPurchaseTodayBalance":500,"MarginPurchaseYesterdayBalance":400,"ShortSaleTodayBalance":5,"ShortSaleYesterdayBalance":5}',1 FROM prices WHERE symbol='7734' AND date>='2026-11-02';
		INSERT INTO margin_days(date,twse,tpex) SELECT date,1000,800 FROM calendar WHERE is_open AND date<='2026-12-11'`)
	d.Entry = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "eq", Left: research.Operand{Field: "margin_balance"}, Right: research.Operand{Value: 0.}},
		{Op: "eq", Left: research.Operand{Field: "short_change"}, Right: research.Operand{Value: 0.}}}}
	d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "margin_balance"}, Right: research.Operand{Value: 100.}}
	margins := func() research.Preflight {
		t.Helper()
		out, err := research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-12-11", research.EngineVersion)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	if out := margins(); !out.Ready {
		t.Fatal("days without margin trading", out.Missing)
	}
	if out, _ := research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-12-11", research.OddLotDaysEngineVersion); out.Ready || len(out.Missing) != 1 {
		t.Fatal("research-v22 does not know them", out.Missing)
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,3,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if state, _, _ := run(research.EngineVersion); state != "completed" {
		t.Fatal("a backtest on margin balances", state)
	}
	var signals string
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg((t->>'side')||' '||(t->>'signal'),',' ORDER BY t->>'key') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1`, version).Scan(&signals)
	if !strings.HasPrefix(signals, "buy 2026-10-20,") || strings.Contains(signals, "buy 2026-11") || strings.Contains(signals, "buy 2026-12") || !strings.Contains(signals, "sell 2026-11-02") {
		t.Fatal("bought while the balance is 0, sold when it is not", signals)
	}
	f.sql(t, `UPDATE margin_days SET gaps='{7734}' WHERE date='2026-10-27'; DELETE FROM margin_days WHERE date='2026-10-28'`)
	if out := margins(); out.Ready || len(out.Missing) != 1 || out.Missing[0].Count != 2 || out.Missing[0].Start != "2026-10-27" || out.Missing[0].End != "2026-10-28" {
		t.Fatal("a listed day without its balance, and one without lists", out.Missing)
	}

	// The shares lent are those of the exchange's trades, 0 without one, and
	// the eight banks' figure is their row together, not twice. An entry on
	// exactly these figures is on 2026-11-03 alone.
	f.sql(t, `INSERT INTO lending_days(date,trades,lots) SELECT date,10,1000 FROM calendar WHERE is_open AND date<='2026-12-11';
		INSERT INTO lending_lots(symbol,date,lots) VALUES('7734','2026-11-03',112),('7734','2026-11-04',5);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockSecuritiesLending','7734','2026-11-03',k,'{"volume":14}',1 FROM unnest(ARRAY['0','1']) k;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockGovernmentBankBuySell','7734',date,k,jsonb_build_object('bank_name',b,'buy',9000,'sell',1000),1 FROM calendar,(VALUES('0','兆豐'),('1','八大官股')) v(k,b) WHERE is_open AND date BETWEEN '2026-10-20' AND '2026-12-11'`)
	d.Entry = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "eq", Left: research.Operand{Field: "lending"}, Right: research.Operand{Value: 112000.}},
		{Op: "eq", Left: research.Operand{Field: "bank_net"}, Right: research.Operand{Value: 8000.}}}}
	d.Exit = research.Condition{Op: "eq", Left: research.Operand{Field: "lending"}, Right: research.Operand{Value: 5000.}}
	if out := margins(); !out.Ready {
		t.Fatal("days without a lending trade", out.Missing)
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,4,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if state, _, _ := run(research.EngineVersion); state != "completed" {
		t.Fatal("a backtest on lending and the banks", state)
	}
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg((t->>'side')||' '||(t->>'signal'),',' ORDER BY t->>'key') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1`, version).Scan(&signals)
	if signals != "buy 2026-11-03,sell 2026-11-04" {
		t.Fatal(signals)
	}
	f.sql(t, `DELETE FROM lending_days WHERE date='2026-11-05'; DELETE FROM dataset_records WHERE dataset='TaiwanStockGovernmentBankBuySell' AND date='2026-11-06'`)
	if out := margins(); out.Ready || len(out.Missing) != 2 {
		t.Fatal("a day whose trades are not known, and one without the banks", out.Missing)
	}
	// The banks' figures the source was asked for on that very day and has none
	// of do not hold instead (user, 2026-12-31): the day is not entered, and an
	// exit condition does not sell on it. An answer of the next day is too early.
	f.sql(t, `INSERT INTO lending_days(date,trades,lots) VALUES('2026-11-05',10,1000); INSERT INTO lending_lots(symbol,date,lots) VALUES('7734','2026-11-06',77);
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,checked_at) VALUES('7734','TaiwanStockTradingDailyReport','2026-11-06','2026-11-06','test','source_missing','2026-11-07')`)
	if out := margins(); out.Ready || len(out.Missing) != 1 || out.Missing[0].Dataset != "TaiwanStockGovernmentBankBuySell" || out.Missing[0].Count != 1 {
		t.Fatal("a day without the banks that may still come", out.Missing)
	}
	f.sql(t, `UPDATE coverage SET checked_at='2026-11-20' WHERE symbol='7734' AND dataset='TaiwanStockTradingDailyReport'`)
	if out := margins(); !out.Ready || !strings.Contains(strings.Join(out.Warnings, "\n"), "1 檔股票共 1 天來源沒有八大行庫資料") {
		t.Fatal("a day the source has no banks of", out.Missing, out.Warnings)
	}
	bank := func(op string, value float64) research.Condition {
		return research.Condition{Op: op, Left: research.Operand{Field: "bank_net"}, Right: research.Operand{Value: value}}
	}
	lent := func(shares float64) research.Condition {
		return research.Condition{Op: "eq", Left: research.Operand{Field: "lending"}, Right: research.Operand{Value: shares}}
	}
	for i, tc := range []struct {
		entry, exit    research.Condition
		signals, notes string
	}{
		{research.Condition{Op: "and", Children: []research.Condition{lent(77000), bank("eq", 8000)}}, bank("lt", 0), "", "八大行庫資料缺漏 2026-11-06"},
		{research.Condition{Op: "and", Children: []research.Condition{lent(5000), bank("eq", 8000)}}, bank("lt", 0), "buy 2026-11-04,sell 2026-11-09", "八大行庫資料缺漏（出場） 2026-11-06"},
	} {
		banks := d
		banks.Entry, banks.Exit = tc.entry, tc.exit
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,$3,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, banks, 40+i).Scan(&version); err != nil {
			t.Fatal(err)
		}
		if state, _, _ := run(research.EngineVersion); state != "completed" {
			t.Fatal("a backtest over a day without the banks", i, state)
		}
		var traded, noted string
		f.app.S.DB.QueryRow(ctx, `SELECT COALESCE(string_agg((t->>'side')||' '||(t->>'signal'),',' ORDER BY t->>'key'),'') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1`, version).Scan(&traded)
		f.app.S.DB.QueryRow(ctx, `SELECT COALESCE(string_agg((t->>'code')||' '||(t->>'key'),',' ORDER BY t->>'key'),'') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.diagnostics) t WHERE b.version_id=$1 AND t->>'code' LIKE '%缺漏%'`, version).Scan(&noted)
		if traded != tc.signals || noted != tc.notes {
			t.Fatal(i, traded, noted)
		}
	}
	f.sql(t, `DELETE FROM coverage WHERE symbol='7734' AND dataset='TaiwanStockTradingDailyReport'; DELETE FROM lending_lots WHERE date='2026-11-06'`)
	// Nothing but odd lots traded on the day without the banks: the backtest
	// does not read it.
	f.sql(t, `UPDATE prices SET open=0,high=0,low=0,close=0,volume=300 WHERE symbol='7734' AND date='2026-11-06'`)
	if out := margins(); !out.Ready {
		t.Fatal("a day of odd lots alone without the banks", out.Missing)
	}

	// A market value the source left out is the close times the shares issued
	// that day; without them the day is missing.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockMarketValue','7734',date,'0','{"market_value":1}',1 FROM calendar WHERE is_open AND date BETWEEN '2026-10-20' AND '2026-12-11' AND date<>'2026-11-10';
		INSERT INTO shares(symbol,date,issued,source,revision) VALUES('7734','2026-11-10',2000000,'test',1)`)
	d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "market_value"}, Right: research.Operand{Value: 1000000.}}
	d.Exit = d.Entry
	if out := margins(); !out.Ready {
		t.Fatal("a day whose market value is worked out", out.Missing)
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,5,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if state, _, _ := run(research.EngineVersion); state != "completed" {
		t.Fatal("a backtest on the market value", state)
	}
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg((t->>'side')||' '||(t->>'signal'),',' ORDER BY t->>'key') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1`, version).Scan(&signals)
	// Sold for its three days, not for the exit condition.
	if signals != "buy 2026-11-10,sell 2026-11-13" {
		t.Fatal(signals)
	}
	f.sql(t, `DELETE FROM shares WHERE symbol='7734' AND date='2026-11-10'`)
	if out := margins(); out.Ready || len(out.Missing) != 1 {
		t.Fatal("a day without its shares", out.Missing)
	}

	// On a day the exchange published no 本益比 of the stock the condition does
	// not hold: 2026-11-05 and 11-06 are passed over, and bought on 11-09. An
	// exit condition does not sell on 11-10. A day not known to be one stops it.
	f.sql(t, `DELETE FROM dataset_records WHERE dataset='TaiwanStockPER' AND symbol='7734';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'TaiwanStockPER','7734',date,'0',jsonb_build_object('PER',CASE WHEN date<'2026-11-05' THEN 30 ELSE 10 END,'PBR',1,'dividend_yield',2),1 FROM calendar WHERE is_open AND date<='2026-12-11' AND date NOT IN ('2026-11-05','2026-11-06','2026-11-10');
		UPDATE prices SET open=60,high=60,low=60,close=60,volume=5000000 WHERE symbol='7734' AND date='2026-11-06'`)
	d.Entry = research.Condition{Op: "lt", Left: research.Operand{Field: "per"}, Right: research.Operand{Value: 20.}}
	d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "per"}, Right: research.Operand{Value: 100.}}
	if out := margins(); out.Ready || len(out.Missing) != 1 || out.Missing[0].Count != 3 {
		t.Fatal("days without a 本益比", out.Missing)
	}
	f.sql(t, `INSERT INTO valuation_unpublished(symbol,date,listed) VALUES('7734','2026-11-05',900),('7734','2026-11-06',900),('7734','2026-11-10',900)`)
	out := margins()
	if !out.Ready || !strings.Contains(strings.Join(out.Warnings, "\n"), "沒有公布本益比、股價淨值比與殖利率：7734") {
		t.Fatal("days without a published 本益比", out.Missing, out.Warnings)
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,6,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if state, _, _ := run(research.EngineVersion); state != "completed" {
		t.Fatal("a backtest on the 本益比", state)
	}
	var notes string
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg((t->>'side')||' '||(t->>'signal'),',' ORDER BY t->>'key') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1`, version).Scan(&signals)
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg((t->>'code')||' '||(t->>'key'),',' ORDER BY t->>'key') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.diagnostics) t WHERE b.version_id=$1 AND t->>'code' LIKE '估值%'`, version).Scan(&notes)
	if !strings.HasPrefix(signals, "buy 2026-11-09,sell 2026-11-12") || notes != "估值未公布 2026-11-05,估值未公布 2026-11-06,估值未公布（出場） 2026-11-10" {
		t.Fatal(signals, notes)
	}
	// So with the list's other two figures, and not with a day it has not been
	// asked about.
	d.Entry = research.Condition{Op: "and", Children: []research.Condition{
		{Op: "lt", Left: research.Operand{Field: "pbr"}, Right: research.Operand{Value: 2.}},
		{Op: "eq", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 60.}}}}
	d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "dividend_yield"}, Right: research.Operand{Value: 0.5}}
	if out := margins(); !out.Ready {
		t.Fatal("days without a published 股價淨值比 and 殖利率", out.Missing)
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,7,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, d).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if state, _, _ := run(research.EngineVersion); state != "completed" {
		t.Fatal("a backtest on 股價淨值比 and 殖利率", state)
	}
	notes = ""
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg((t->>'code')||' '||(t->>'key'),',' ORDER BY t->>'key') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.diagnostics) t WHERE b.version_id=$1 AND t->>'code' LIKE '估值%'`, version).Scan(&notes)
	if !strings.Contains(notes, "估值未公布 2026-11-06") {
		t.Fatal(notes)
	}
	f.sql(t, `DELETE FROM valuation_unpublished WHERE date='2026-11-06'`)
	if out := margins(); out.Ready || len(out.Missing) != 1 || out.Missing[0].Count != 1 {
		t.Fatal("a day the list has not been asked about", out.Missing)
	}

	// 月營收年增率 without a revenue to compare with: 2330's of 2026-10, known on
	// 2026-11-10, has none of the year before, and that of 2025-11 is 0. Until
	// MOPS's tables of the month have been read it may only be missing.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockMonthRevenue','2330',(m+interval '1 month')::date,'0',jsonb_build_object('revenue',CASE WHEN m>='2026-01-01' THEN 100 WHEN m='2025-11-01' THEN 0 ELSE 50 END,'revenue_year',extract(year FROM m)::int,'revenue_month',extract(month FROM m)::int),1
		FROM generate_series('2025-05-01'::date,'2026-11-01','1 month') m WHERE m NOT IN ('2025-10-01','2025-12-01');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockFinancialStatements','2330','2026-09-30','EPS','{"type":"EPS","value":5}',1)`)
	growth := func(op string, value float64) research.Condition {
		return research.Condition{Op: op, Left: research.Operand{Field: "revenue_yoy"}, Right: research.Operand{Value: value}}
	}
	d.Symbols, d.Exit = []string{"2330"}, growth("lt", 0)
	eps := research.Condition{Op: "gt", Left: research.Operand{Field: "eps"}, Right: research.Operand{Value: 9.}}
	const absent = "營收成長率無法計算"
	for i, tc := range []struct {
		read          bool
		entry         research.Condition
		sort          string
		hold          int
		state         string
		warned        bool
		code, first   string
		days, stopped int
	}{
		// Held on the day, it stops at its exit condition.
		{false, growth("gt", 0.5), "", 3, "completed_with_errors", true, "unknown_exit", "2026-11-10", 1, 1},
		{true, growth("gt", 0.5), "", 3, "completed", true, absent, "2026-11-10", 24, 0},
		// A held one is not sold by its exit condition.
		{true, growth("gt", 0.5), "", 1000, "completed", true, absent + "（出場）", "2026-11-10", 24, 0},
		// Nor is a stock entered whose sort value it is.
		{true, research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}, "revenue_yoy", 3, "completed", true, absent, "2026-11-10", 24, 0},
		// A figure that is missing as well stops it, once the held one is sold:
		// the report comes on 11-14.
		{true, research.Condition{Op: "or", Children: []research.Condition{growth("gt", 0.5), eps}}, "", 3, "completed_with_errors", true, "unknown_condition", "2026-11-12", 3, 1},
	} {
		if tc.read {
			f.sql(t, `INSERT INTO revenue_months(month,companies,filled) VALUES('2026-10-01',1900,0) ON CONFLICT DO NOTHING`)
		}
		s := d
		s.Entry, s.HoldDays = tc.entry, tc.hold
		if tc.sort != "" {
			s.Sort = research.Operand{Field: tc.sort}
		}
		out, err := research.InspectVersion(ctx, f.app.S, s, "2026-09-01", "2026-12-11", research.EngineVersion)
		months := "1 檔股票共 1 個月算不出月營收年增率"
		if tc.read {
			months = "1 檔股票共 2 個月算不出月營收年增率"
		}
		if err != nil || !out.Ready || strings.Contains(strings.Join(out.Warnings, "\n"), months) != tc.warned {
			t.Fatal(i, err, out.Missing, out.Warnings)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO strategy_versions(strategy_id,version,definition) SELECT strategy_id,$3,$2 FROM strategy_versions WHERE id=$1 RETURNING id`, version, s, 60+i).Scan(&version); err != nil {
			t.Fatal(err)
		}
		state, _, _ := run(research.EngineVersion)
		var first string
		var days, stopped, late int
		f.app.S.DB.QueryRow(ctx, `SELECT coalesce(min(left(t->>'key',10)) FILTER(WHERE t->>'code'=$2),''),count(*) FILTER(WHERE t->>'code' LIKE $3||'%' OR t->>'code'=$2),count(*) FILTER(WHERE t->>'code' LIKE 'unknown%') FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.diagnostics) t WHERE b.version_id=$1`, version, tc.code, absent).Scan(&first, &days, &stopped)
		f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM backtest_steps s JOIN backtests b ON b.id=s.run_id, jsonb_array_elements(s.trades) t WHERE b.version_id=$1 AND t->>'side'='buy' AND t->>'signal'>='2026-11-10'`, version).Scan(&late)
		if state != tc.state || days != tc.days || stopped != tc.stopped || late != 0 || first < tc.first || first > "2026-11-13" {
			t.Fatal(i, state, first, days, stopped, late)
		}
	}
}
