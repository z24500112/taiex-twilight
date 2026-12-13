package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"
	"twstock/internal/research"
)

// Take-profit and stop-loss conditions through the backtest worker, whose
// steps read one day's bars and hand a held stock its recent ones, trade as
// a portfolio stepped over the stocks' whole series does: trade for trade.
func TestExitConditionsMatchTheWholeSeries(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1101','波動甲','twse','stock','1962-02-09'),('2330','波動乙','twse','stock','1994-09-05');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-03-02'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		CROSS JOIN LATERAL (SELECT round((100+12*sin(c.n/4.0+CASE i.symbol WHEN '1101' THEN 0 ELSE 1.7 END)+4*sin(c.n*1.7)+0.02*c.n)::numeric,2) v) x;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-03-02','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;`)
	gte := func(o research.Operand, v float64) research.Condition {
		return research.Condition{Op: "gte", Left: o, Right: research.Operand{Value: v}}
	}
	take := research.Condition{Op: "and", Children: []research.Condition{
		gte(research.Operand{Field: "position_return"}, .04),
		{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "close", Lag: 1}},
	}}
	stop := gte(research.Operand{Field: "position_drawdown"}, .06)
	d := research.DefaultDefinition()
	d.Markets, d.Symbols = []string{"twse"}, []string{"1101", "2330"}
	d.HoldDays, d.MaxPositions, d.Allocation = 30, 2, .4
	d.Sets = []research.ConditionSet{{Name: "波段", Entry: research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 5}},
		Exit: research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}, TakeProfitIf: &take, StopLossIf: &stop}}
	d.Normalize()
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(d)
	var version, rid, jid int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'停利停損驗收',$1 FROM users RETURNING id)
		INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id`, raw).Scan(&version); err != nil {
		t.Fatal(err)
	}
	start, end := "2026-06-01", "2026-10-30"
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version)
		SELECT min(id),$1,$2::date,$3::date,$4 FROM users RETURNING id`, version, start, end, research.EngineVersion).Scan(&rid); err != nil {
		t.Fatal(err)
	}
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message,state) SELECT 'backtest',
		jsonb_build_object('run_id',$1::bigint,'fill_missing',false,'start',$2::text,'end',$3::text),min(id),'等待資料檢查與回測','paused' FROM users RETURNING id`, rid, start, end).Scan(&jid); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE backtests SET job_id=$1 WHERE id=$2`, jid, rid)
	f.sql(t, `UPDATE jobs SET state='queued' WHERE id=$1`, jid)
	worker, stopWorker := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- (research.Worker{S: f.app.S}).Run(worker) }()
	defer func() { stopWorker(); <-done }()
	state := ""
	for deadline := time.Now().Add(90 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
		if state == "completed" || state == "completed_with_errors" || state == "needs_input" {
			break
		}
	}
	if state != "completed" {
		var message string
		f.app.S.DB.QueryRow(ctx, `SELECT message FROM jobs WHERE id=$1`, jid).Scan(&message)
		t.Fatal(state, message)
	}
	type trade struct {
		Symbol, Side, Key, Reason string
		Shares, Price             float64
	}
	brief := func(trades []research.Trade) []trade {
		out := []trade{}
		for _, x := range trades {
			out = append(out, trade{x.Symbol, x.Side, x.Key, x.Reason, x.Shares, x.Price})
		}
		return out
	}
	steps, err := f.app.S.DB.Query(ctx, `SELECT trades FROM backtest_steps WHERE run_id=$1 ORDER BY step_key`, rid)
	if err != nil {
		t.Fatal(err)
	}
	byWorker := []trade{}
	for steps.Next() {
		var b []byte
		steps.Scan(&b)
		var list []research.Trade
		json.Unmarshal(b, &list)
		byWorker = append(byWorker, brief(list)...)
	}
	steps.Close()

	// The whole series, stepped in memory with the engine's rules.
	inputs := map[string]research.Input{}
	instruments, err := research.Universe(ctx, f.app.S, d, start, end)
	if err != nil {
		t.Fatal(err)
	}
	for _, inst := range instruments {
		in, err := research.LoadVersion(ctx, f.app.S, d, inst, start, end, research.EngineVersion)
		if err != nil {
			t.Fatal(err)
		}
		inputs[inst.Symbol] = in
	}
	p := research.NewPortfolio(d)
	p.SuspensionWindows, p.UntradedDays, p.CorporateActions, p.ConditionSets, p.ExitConditions = true, true, true, true, true
	days, _ := f.app.S.DB.Query(ctx, `SELECT date::text FROM calendar WHERE market='all' AND is_open AND date BETWEEN $1::date AND $2::date ORDER BY date`, start, end)
	whole := []trade{}
	for days.Next() {
		var day string
		days.Scan(&day)
		whole = append(whole, brief(research.DailyStep(&p, d, inputs, day).Trades)...)
	}
	days.Close()

	reasons := map[string]int{}
	for _, x := range byWorker {
		reasons[x.Reason]++
	}
	if reasons["停利條件"] == 0 || reasons["停損條件"] == 0 {
		t.Fatal("both conditions should sell", reasons)
	}
	if fmt.Sprint(byWorker) != fmt.Sprint(whole) {
		for i := 0; i < len(byWorker) && i < len(whole); i++ {
			if byWorker[i] != whole[i] {
				t.Fatalf("trade %d: worker %v, whole series %v", i, byWorker[i], whole[i])
			}
		}
		t.Fatal(len(byWorker), len(whole))
	}
	t.Logf("%d trades %v", len(byWorker), reasons)
}
