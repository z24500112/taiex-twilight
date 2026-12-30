package httpapi

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
	"twstock/internal/research"
)

// The figures of the last days' institutional and broker trading have no
// value while a suspension, a capital reduction, a day of odd lots alone, a
// listing or a delisting is among the days. The backtest does not enter the
// stock then, so the check before it does not take them for missing: for
// every such figure, of the foreign investors, the trusts, the dealers and
// the brokers alike. A day that is really missing still stops it.
func TestBacktestChipWindowsOverPauses(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES('6173','停牌驗收','twse','stock','2002-04-19',NULL),('1618','減資驗收','twse','stock','2002-04-19',NULL),
		('1472','零股驗收','twse','stock','2002-04-19',NULL),('3715','上市驗收','twse','stock','2026-09-15',NULL),('6806','下市驗收','twse','stock','2002-04-19','2026-10-20'),('6174','正常驗收','twse','stock','2002-04-19',NULL);
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-05-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,50+n%5,51+n%5,49+n%5,50+n%5,10000000,500000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		WHERE i.symbol IN ('6173','1618','1472','3715','6806','6174') AND NOT (i.symbol='6173' AND c.date BETWEEN '2026-10-07' AND '2026-10-16') AND NOT (i.symbol='1618' AND c.date BETWEEN '2026-09-21' AND '2026-09-25')
		AND NOT (i.symbol='3715' AND c.date<'2026-09-15') AND NOT (i.symbol='6806' AND c.date>='2026-10-20');
		UPDATE prices SET open=50,high=51,low=49,close=50 WHERE symbol='1618' AND date='2026-09-18';
		INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) SELECT symbol,date,5000,1000,3000,1000,2000,1000,'test',1 FROM prices;
		UPDATE prices SET open=0,high=0,low=0,close=0,volume=300,amount=15000 WHERE symbol='1472' AND date='2026-10-08';
		INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT symbol,date,9000,2000,15,'test',1 FROM prices WHERE close>0;
		INSERT INTO broker_branch_days(symbol,date,row_count,revision) SELECT symbol,date,2,1 FROM prices WHERE close>0;
		INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) SELECT symbol,date,b,b,CASE b WHEN '9A00' THEN volume ELSE 0 END,CASE b WHEN '9A00' THEN 0 ELSE volume END,1 FROM prices,unnest(ARRAY['9A00','7000']) b WHERE close>0;
		INSERT INTO shares(symbol,date,issued,source,revision) SELECT symbol,min(date),100000000,'test',1 FROM prices GROUP BY symbol;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockCapitalReductionReferencePrice','1618','2026-09-28','test',
			'{"date":"2026-09-28","ReasonforCapitalReduction":"Cash refund","ClosingPriceonTheLastTradingDay":50,"PostReductionReferencePrice":54.44,"OpeningReferencePrice":54.4}',1);
		INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason) VALUES('6173','suspension','2026-10-07','2026-10-19','2026-10-06','test','reduction','減資換發股票停止買賣');
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-05-01','2026-10-30','test','fetched'
		FROM unnest(ARRAY['6173','1618','1472','3715','6806','6174']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	base := research.DefaultDefinition()
	base.Markets, base.Symbols, base.HoldDays = []string{"twse"}, []string{"6173", "1618", "1472", "3715", "6806", "6174"}, 1000
	never := func(id string) research.Condition {
		return research.Condition{Op: "gt", Left: research.Operand{Field: id}, Right: research.Operand{Value: 1e15}}
	}
	inspect := func(d research.Definition) research.Preflight {
		t.Helper()
		out, err := research.InspectVersion(ctx, f.app.S, d, "2026-09-01", "2026-10-30", research.EngineVersion)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	// Every figure of the four that a strategy can read.
	groups, all := map[string][]string{}, 0
	for _, field := range research.Fields {
		if field.Group != "法人與主力" && field.Group != "區間主力" && field.Group != "籌碼整張累計" || strings.HasPrefix(field.ID, "foreign_trust") {
			continue
		}
		actor, _, _ := strings.Cut(field.ID, "_")
		if strings.HasPrefix(field.ID, "m") {
			actor = "broker"
		}
		groups[actor] = append(groups[actor], field.ID)
		all++
	}
	if len(groups) != 4 || all < 80 {
		t.Fatal(len(groups), all, groups)
	}
	both := func(id string) research.Definition {
		d := base
		d.Entry = never(id)
		d.Exit = never(id)
		return d
	}
	for actor, ids := range groups {
		for _, id := range ids {
			if out := inspect(both(id)); !out.Ready {
				t.Error(actor, id, out.Missing)
			}
		}
	}
	if t.Failed() {
		return
	}

	// The backtest itself goes on past them, held stocks included.
	worker, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stop(); <-done }()
	run := func(name string, d research.Definition) (state string, codes map[string]int) {
		t.Helper()
		var rid, jid int64
		if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),$2,$1 FROM users RETURNING id,user_id),
			v AS (INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id)
			INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version) SELECT s.user_id,v.id,'2026-09-01','2026-10-30',$3 FROM s,v RETURNING id`, d, name, research.EngineVersion).Scan(&rid); err != nil {
			t.Fatal(err)
		}
		if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
			jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start','2026-09-01','end','2026-10-30'),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid).Scan(&jid); err != nil {
			t.Fatal(err)
		}
		f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
		f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
		for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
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
	for actor, ids := range groups {
		// Entries on any of the figures, and exits of stocks held on them.
		for side, d := range map[string]research.Definition{"entry": base, "exit": base} {
			// A group of conditions has twenty at most.
			any := research.Condition{Op: "or"}
			for i := 0; i < len(ids); i += 20 {
				group := research.Condition{Op: "or"}
				for _, id := range ids[i:min(i+20, len(ids))] {
					group.Children = append(group.Children, never(id))
				}
				any.Children = append(any.Children, group)
			}
			d.Entry, d.Exit = any, never("close")
			if side == "exit" {
				d.Entry, d.Exit = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}, any
			}
			state, codes := run(fmt.Sprintf("籌碼停牌驗收 %s %s", actor, side), d)
			if state != "completed" || codes["unknown_condition"]+codes["unknown_exit"]+codes["daily_gap"] != 0 {
				t.Error(actor, side, state, codes)
			}
			if actor != "dealer" && codes["suspension_"+side] == 0 {
				t.Error(actor, side, "went past no day", codes)
			}
		}
	}

	// A day really missing is one still, among a suspension's days too.
	f.sql(t, `DELETE FROM institutional WHERE symbol IN ('6174','6173') AND date='2026-10-20'; DELETE FROM broker_daily WHERE symbol IN ('6174','6173') AND date='2026-10-20';
		DELETE FROM broker_branch_days WHERE symbol IN ('6174','6173') AND date='2026-10-20'; DELETE FROM institutional WHERE symbol='3715' AND date='2026-09-17'`)
	for _, id := range []string{"trust_capital5", "foreign_net_lots10", "broker_capital5", "trust_whole_lots5", "broker_interval_lots5", "broker_interval_whole_capital10"} {
		missing := map[string]bool{}
		for _, m := range inspect(both(id)).Missing {
			missing[m.Symbol] = true
		}
		listing := !strings.HasPrefix(id, "broker")
		if !missing["6174"] || !missing["6173"] || missing["3715"] != listing || missing["1618"] || missing["1472"] || missing["6806"] {
			t.Error(id, missing)
		}
	}
	// 主力 the source was asked for and has none of does not hold instead
	// (user, 2026-12-30); one it was asked for too early, or not at all, and
	// the other figures of the day, are missing as before.
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,checked_at) VALUES('6174','TaiwanStockTradingDailyReport','2026-10-20','2026-10-20','test','source_missing','2026-10-28'),
		('6173','TaiwanStockTradingDailyReport','2026-10-20','2026-10-20','test','no_data','2026-10-21')`)
	for _, id := range []string{"broker_capital5", "broker_net_lots10", "broker_interval_lots5", "broker_interval_whole_capital10", "trust_capital5"} {
		out, missing := inspect(both(id)), map[string]bool{}
		for _, m := range out.Missing {
			missing[m.Symbol] = true
		}
		trust := id == "trust_capital5"
		if missing["6174"] != trust || !missing["6173"] || !trust && !strings.Contains(strings.Join(out.Warnings, "\n"), "1 檔股票共 1 天來源沒有主力資料") {
			t.Error(id, missing, out.Warnings)
		}
	}
	f.sql(t, `UPDATE coverage SET checked_at='2026-10-28' WHERE dataset='TaiwanStockTradingDailyReport'`)
	for side, d := range map[string]research.Definition{"entry": base, "exit": base} {
		code := "主力資料缺漏"
		any := research.Condition{Op: "or"}
		for i := 0; i < len(groups["broker"]); i += 20 {
			group := research.Condition{Op: "or"}
			for _, id := range groups["broker"][i:min(i+20, len(groups["broker"]))] {
				group.Children = append(group.Children, never(id))
			}
			any.Children = append(any.Children, group)
		}
		d.Entry, d.Exit = any, never("close")
		if side == "exit" {
			d.Entry, d.Exit, code = research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}, any, "主力資料缺漏（出場）"
		}
		if state, codes := run("主力缺漏驗收 "+side, d); state != "completed" || codes[code] == 0 || codes["unknown_condition"]+codes["unknown_exit"] != 0 {
			t.Error("主力 without a source", side, state, codes)
		}
	}
	// So is a day whose price is: its close is not 0 but not there.
	f.sql(t, `UPDATE prices SET open=NULL,high=NULL,low=NULL,close=NULL WHERE symbol='1472' AND date='2026-10-08'`)
	if out := inspect(both("broker_capital5")); !strings.Contains(fmt.Sprint(out.Missing), "1472") {
		t.Error("a day without its price", out.Missing)
	}
}
