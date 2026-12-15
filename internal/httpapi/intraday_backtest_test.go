package httpapi

import (
	"context"
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"twstock/internal/research"
)

// research-v19 through the worker: an entry on 盤中漲跌幅 at 10:00 fills at
// the official minute K's open of the next traded minute, on the day, and
// only where the minutes before 10:00 had risen past the reference price.
func TestIntradayEntriesThroughTheWorker(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	// Two stocks over 2026-05-04..10-30; every minute 09:00-13:24 and the
	// 13:30 close trade 1,000 shares, the price swinging around the day's
	// reference (the close before) by up to 4%, differently each day.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('1101','盤中甲','twse','stock','1962-02-09'),('2330','盤中乙','twse','stock','1994-09-05');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-03-02'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		CROSS JOIN LATERAL (SELECT round((100+12*sin(c.n/4.0+CASE i.symbol WHEN '1101' THEN 0 ELSE 1.7 END)+0.02*c.n)::numeric,2) v) x;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',p.symbol,p.date,'test',jsonb_build_object('limit_up',1000,'limit_down',1,'reference_price',coalesce(lag(p.close) OVER (PARTITION BY p.symbol ORDER BY p.date),p.close)),1 FROM prices p;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-03-02','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;
		INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
		SELECT p.symbol,p.date,(p.date+time '09:00'+m*interval '1 minute') AT TIME ZONE 'Asia/Taipei','regular',x,x,x,x,1000,1
		FROM (SELECT symbol,date,coalesce(lag(close) OVER (PARTITION BY symbol ORDER BY date),close) ref,row_number() OVER (PARTITION BY symbol ORDER BY date) n FROM prices) p
		CROSS JOIN (SELECT g m FROM generate_series(0,264) g UNION ALL SELECT 270) mm
		CROSS JOIN LATERAL (SELECT round((p.ref*(1+0.04*sin(p.n*1.3+CASE p.symbol WHEN '1101' THEN 0 ELSE 2 END+mm.m/50.0)))::numeric,2) x) y
		WHERE p.date>='2026-05-04';
		INSERT INTO official_minute_days(symbol,date,row_count,revision) SELECT symbol,date,count(*),1 FROM official_minutes GROUP BY 1,2;
		INSERT INTO minute_evidence_checks(symbol,date,status) SELECT symbol,date,'verified' FROM official_minute_days;`)
	d := research.DefaultDefinition()
	d.Markets, d.Symbols = []string{"twse"}, []string{"1101", "2330"}
	d.Commission, d.MinimumFee, d.Slippage, d.Allocation, d.MaxPositions, d.HoldDays = 0, 0, 0, .4, 2, 3
	d.Entry = research.Condition{Op: "gt", Left: research.Operand{Field: "intraday_change", At: "10:00"}, Right: research.Operand{Value: .02}}
	d.Exit = research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}
	d.Normalize()
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(d)
	var version, rid, jid int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'盤中進場',$1 FROM users RETURNING id)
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
	for deadline := time.Now().Add(120 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		f.app.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state)
		if state == "completed" || state == "completed_with_errors" || state == "needs_input" || state == "failed" {
			break
		}
	}
	if state != "completed" {
		var message string
		var preflight []byte
		f.app.S.DB.QueryRow(ctx, `SELECT j.message,b.preflight FROM jobs j JOIN backtests b ON b.job_id=j.id WHERE j.id=$1`, jid).Scan(&message, &preflight)
		t.Fatal(state, message, string(preflight))
	}
	rows, err := f.app.S.DB.Query(ctx, `SELECT trades FROM backtest_steps WHERE run_id=$1 ORDER BY step_key`, rid)
	if err != nil {
		t.Fatal(err)
	}
	trades := []research.Trade{}
	for rows.Next() {
		var b []byte
		rows.Scan(&b)
		var list []research.Trade
		json.Unmarshal(b, &list)
		trades = append(trades, list...)
	}
	rows.Close()
	buys := 0
	for _, tr := range trades {
		if tr.Side != "buy" {
			continue
		}
		buys++
		date, clock, ok := strings.Cut(tr.Key, "T")
		if !ok || clock <= "10:00" || tr.Signal != date+"T10:00" {
			t.Fatalf("a buy not after its 10:00 decision: %+v", tr)
		}
		// The fill is the minute's official open; the decision read the
		// minutes before 10:00 against the reference price.
		var open, before, reference float64
		if err := f.app.S.DB.QueryRow(ctx, `SELECT
			(SELECT open::float8 FROM official_minutes WHERE symbol=$1 AND date=$2::date AND minute=($2::date+$3::time) AT TIME ZONE 'Asia/Taipei'),
			(SELECT close::float8 FROM official_minutes WHERE symbol=$1 AND date=$2::date AND minute<($2::date+time '10:00') AT TIME ZONE 'Asia/Taipei' ORDER BY minute DESC LIMIT 1),
			(SELECT (payload->>'reference_price')::float8 FROM dataset_records WHERE dataset='TaiwanStockPriceLimit' AND symbol=$1 AND date=$2::date)`,
			tr.Symbol, date, clock).Scan(&open, &before, &reference); err != nil {
			t.Fatal(err)
		}
		// A purchase rounds up to the tick, as at the open (no slippage here).
		tick := research.Tick(open, "stock")
		filled := math.Round(math.Ceil(open/tick-1e-8)*tick*100) / 100
		if tr.Price != filled || before/reference-1 <= .02 || clock != "10:01" {
			t.Fatalf("buy %+v: open %v, 09:59 close %v, reference %v", tr, open, before, reference)
		}
	}
	if buys == 0 {
		t.Fatal("no 盤中 entry over five months", len(trades))
	}
	// Every day the condition held for a stock not held, with a slot free,
	// the stock was bought: count the days it held at all.
	var held int
	f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM official_minutes o JOIN dataset_records r ON r.dataset='TaiwanStockPriceLimit' AND r.symbol=o.symbol AND r.date=o.date
		WHERE o.date BETWEEN $1::date AND $2::date AND o.minute=(o.date+time '09:59') AT TIME ZONE 'Asia/Taipei' AND o.close/(r.payload->>'reference_price')::numeric-1>0.02`, start, end).Scan(&held)
	if held < buys {
		t.Fatal("more buys than days the condition held", buys, held)
	}
	t.Logf("%d 盤中 buys on %d stock-days the 10:00 condition held, %d trades", buys, held, len(trades))
}
