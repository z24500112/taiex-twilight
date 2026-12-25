package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
	"twstock/internal/research"
)

// wholeSeriesTrade is a trade as both runs must agree on it.
type wholeSeriesTrade struct {
	Symbol, Side, Key, Reason string
	Shares, Price             float64
	Add, Extended             bool
}

// matchWholeSeries seeds two swinging stocks and a third, 6806, delisted on
// 2026-08-17 (its last trade the day before), the TAIEX's official daily
// close swinging over 18 weeks (and a sampled one besides), backtests d over 2026-06-01 to
// 10-30 through the worker, whose steps read one day's bars and hand a held
// stock its recent ones, and steps a portfolio over the stocks' whole series
// in memory with the engine's rules: the trades must agree, trade for trade.
// d trades 1101 and 2330 unless it names its own stocks. It returns the
// trades, the run and the fixture. change is run on the seeded rows first.
func matchWholeSeries(t *testing.T, d research.Definition, change ...string) ([]wholeSeriesTrade, int64, *recoveryFixture) {
	t.Helper()
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES('1101','波動甲','twse','stock','1962-02-09',NULL),('2330','波動乙','twse','stock','1994-09-05',NULL),('6806','下市丙','twse','stock','2017-12-26','2026-08-17');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-03-02'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,v,v+1,v-1,v,10000000,v*10000000,'twse','test',1
		FROM instruments i CROSS JOIN (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c
		CROSS JOIN LATERAL (SELECT round((100+12*sin(c.n/4.0+CASE i.symbol WHEN '1101' THEN 0 WHEN '2330' THEN 1.7 ELSE 3.1 END)+4*sin(c.n*1.7)+0.02*c.n)::numeric,2) v) x
		WHERE i.delisted_on IS NULL OR c.date<i.delisted_on;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockPriceLimit',symbol,date,'test',jsonb_build_object('limit_up',1000,'limit_down',1),1 FROM prices;
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status) SELECT s,ds,'2026-03-02','2026-10-30','test','no_data'
		FROM unnest(ARRAY['1101','2330','6806']) s, unnest(ARRAY['TaiwanStockDividend','TaiwanStockSplitPrice','TaiwanStockCapitalReductionReferencePrice']) ds;
		INSERT INTO market_bars(product,contract,resolution,session,trading_date,start_time,source_kind,payload)
		SELECT 'TAIEX','','day','day',c.date,c.date+time '09:00',x.source,jsonb_build_object('close',round((20000+1500*sin(c.n/9.0))::numeric,2),'forming',false)
		FROM (SELECT date,row_number() OVER (ORDER BY date) n FROM calendar WHERE is_open) c, (VALUES ('official'),('sampled')) x(source);`)
	for _, q := range change {
		f.sql(t, q)
	}
	d.Markets = []string{"twse"}
	if len(d.Symbols) == 0 {
		d.Symbols = []string{"1101", "2330"}
	}
	d.Normalize()
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(d)
	var version, rid, jid int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) SELECT min(id),'整段比對',$1 FROM users RETURNING id)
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
		var why string
		f.app.S.DB.QueryRow(ctx, `SELECT COALESCE(string_agg(DISTINCT x->>'key'||' '||(x->>'symbol')||' '||(x->>'message'),'；'),'') FROM backtest_steps s,jsonb_array_elements(s.diagnostics) x WHERE run_id=$1`, rid).Scan(&why)
		t.Fatal(state, message, why)
	}
	brief := func(trades []research.Trade) []wholeSeriesTrade {
		out := []wholeSeriesTrade{}
		for _, x := range trades {
			out = append(out, wholeSeriesTrade{x.Symbol, x.Side, x.Key, x.Reason, x.Shares, x.Price, x.Add, x.Extended})
		}
		return out
	}
	steps, err := f.app.S.DB.Query(ctx, `SELECT trades FROM backtest_steps WHERE run_id=$1 ORDER BY step_key`, rid)
	if err != nil {
		t.Fatal(err)
	}
	byWorker := []wholeSeriesTrade{}
	for steps.Next() {
		var b []byte
		steps.Scan(&b)
		var list []research.Trade
		json.Unmarshal(b, &list)
		byWorker = append(byWorker, brief(list)...)
	}
	steps.Close()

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
	p.SuspensionWindows, p.UntradedDays, p.CorporateActions, p.ConditionSets, p.ExitConditions, p.HoldAndAdd, p.DelistingDays = true, true, true, true, true, true, true
	days, _ := f.app.S.DB.Query(ctx, `SELECT date::text FROM calendar WHERE market='all' AND is_open AND date BETWEEN $1::date AND $2::date ORDER BY date`, start, end)
	whole := []wholeSeriesTrade{}
	for days.Next() {
		var day string
		days.Scan(&day)
		whole = append(whole, brief(research.DailyStep(&p, d, inputs, day).Trades)...)
	}
	days.Close()
	if fmt.Sprint(byWorker) != fmt.Sprint(whole) {
		for i := 0; i < len(byWorker) && i < len(whole); i++ {
			if byWorker[i] != whole[i] {
				t.Fatalf("trade %d: worker %v, whole series %v", i, byWorker[i], whole[i])
			}
		}
		t.Fatal(len(byWorker), len(whole))
	}
	return byWorker, rid, f
}

func gteValue(o research.Operand, v float64) research.Condition {
	return research.Condition{Op: "gte", Left: o, Right: research.Operand{Value: v}}
}

// swingSet enters on a close above the 5-day average and never exits by its
// exit condition.
func swingSet() research.ConditionSet {
	return research.ConditionSet{Name: "波段", Entry: research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 5}},
		Exit: research.Condition{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Value: 0.}}}
}

// Take-profit and stop-loss conditions (research-v14) trade the same through
// the worker as over the whole series.
func TestExitConditionsMatchTheWholeSeries(t *testing.T) {
	take := research.Condition{Op: "and", Children: []research.Condition{
		gteValue(research.Operand{Field: "position_return"}, .04),
		{Op: "lt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "close", Lag: 1}},
	}}
	stop := gteValue(research.Operand{Field: "position_drawdown"}, .06)
	set := swingSet()
	set.TakeProfitIf, set.StopLossIf = &take, &stop
	d := research.DefaultDefinition()
	d.HoldDays, d.MaxPositions, d.Allocation = 30, 2, .4
	d.Sets = []research.ConditionSet{set}
	trades, _, _ := matchWholeSeries(t, d)
	reasons := map[string]int{}
	for _, x := range trades {
		reasons[x.Reason]++
	}
	if reasons["停利條件"] == 0 || reasons["停損條件"] == 0 {
		t.Fatal("both conditions should sell", reasons)
	}
	t.Logf("%d trades %v", len(trades), reasons)
}

// The day after a purchase trades the same through the worker as over the whole
// series (research-v21): a sale the day's close decided, an add, and a condition
// that reads back past the purchase.
func TestTheDayAfterAPurchaseMatchesTheWholeSeries(t *testing.T) {
	low := research.Operand{Field: "low", Lag: 1, Window: 4, Aggregate: "min"}
	for name, change := range map[string]func(*research.ConditionSet){
		"sale": func(s *research.ConditionSet) {
			stop := gteValue(research.Operand{Field: "position_drawdown"}, .5)
			s.TakeProfit, s.StopLossIf = new(float64), &stop
			*s.TakeProfit = .004
		},
		"add": func(s *research.ConditionSet) {
			add, once := gteValue(research.Operand{Field: "position_return"}, .003), 1
			s.AddIf, s.MaxAdds = &add, &once
		},
		"reads back": func(s *research.ConditionSet) {
			s.StopLossIf = &research.Condition{Op: "gt", Left: research.Operand{Field: "close"}, Right: low}
			s.TakeProfit = new(float64)
			*s.TakeProfit = .5
		},
	} {
		t.Run(name, func(t *testing.T) {
			set := swingSet()
			change(&set)
			d := research.DefaultDefinition()
			d.HoldDays, d.MaxPositions, d.Allocation = 5, 2, .3
			d.Sets = []research.ConditionSet{set}
			// Bought at the day's low, one up at its close.
			trades, _, f := matchWholeSeries(t, d, `UPDATE prices SET open=low`)
			day := map[string]int{}
			rows, err := f.app.S.DB.Query(context.Background(), `SELECT DISTINCT date::text FROM prices ORDER BY 1`)
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				var s string
				rows.Scan(&s)
				day[s] = len(day)
			}
			bought, next := map[string]int{}, 0
			for _, x := range trades {
				if x.Side == "buy" && !x.Add {
					bought[x.Symbol] = day[x.Key]
				} else if day[x.Key] == bought[x.Symbol]+1 {
					next++
				}
			}
			if next == 0 {
				t.Fatal("nothing traded the day after a purchase", trades)
			}
			t.Logf("%d trades, %d the day after a purchase", len(trades), next)
		})
	}
}

// Hold and add conditions (research-v16) trade the same through the worker
// as over the whole series: held past 3 days while above the 5-day average
// and the day before's close, added to while up 2%.
func TestHoldAndAddMatchTheWholeSeries(t *testing.T) {
	hold := research.Condition{Op: "and", Children: []research.Condition{
		{Op: "gt", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "sma", Period: 5}},
		{Op: "gte", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "close", Lag: 1}},
	}}
	add := gteValue(research.Operand{Field: "position_return"}, .02)
	three, once := 3, 1
	set := swingSet()
	set.HoldDays, set.HoldIf, set.AddIf, set.MaxAdds = &three, &hold, &add, &once
	d := research.DefaultDefinition()
	d.HoldDays, d.MaxPositions, d.Allocation = 30, 2, .3
	d.Sets = []research.ConditionSet{set}
	trades, _, _ := matchWholeSeries(t, d)
	adds, extended := 0, 0
	for _, x := range trades {
		if x.Add {
			adds++
		}
		if x.Extended {
			extended++
		}
	}
	if adds == 0 || extended == 0 {
		t.Fatal("both conditions should act", adds, extended, len(trades))
	}
	t.Logf("%d trades, %d adds, %d sales kept past their days", len(trades), adds, extended)
}

// A stock delisted in the range (research-v17) ends its trading on its
// delisting day: held then, it stays at its last close to the end, the same
// through the worker as over the whole series, and the run completes.
func TestDelistingMatchesTheWholeSeries(t *testing.T) {
	set := swingSet()
	d := research.DefaultDefinition()
	d.HoldDays, d.MaxPositions, d.Allocation = 60, 3, .3
	d.Symbols = []string{"1101", "2330", "6806"}
	d.Sets = []research.ConditionSet{set}
	trades, rid, f := matchWholeSeries(t, d)
	var held int
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT count(*) FROM backtest_steps s, jsonb_array_elements(s.diagnostics) x
		WHERE s.run_id=$1 AND x->>'code'='delisted_held' AND x->>'symbol'='6806' AND s.step_key='2026-08-17'`, rid).Scan(&held); err != nil {
		t.Fatal(err)
	}
	var last float64
	f.app.S.DB.QueryRow(context.Background(), `SELECT (result->'positions'->'6806'->>'last_price')::float FROM backtests WHERE id=$1`, rid).Scan(&last)
	var close float64
	f.app.S.DB.QueryRow(context.Background(), `SELECT close FROM prices WHERE symbol='6806' AND date='2026-08-14'`).Scan(&close)
	if held != 1 || last != close {
		t.Fatal("6806 should be held through its delisting at its last close", held, last, close, trades)
	}
	t.Logf("%d trades; 6806 held at %v", len(trades), last)
}

// A market condition (research-v18) reads the TAIEX's official close and its
// 20-day average, the same through the worker as over the whole series: every
// purchase's signal day had the index above its average, which some days of
// the range did not.
func TestMarketIndexMatchesTheWholeSeries(t *testing.T) {
	set := swingSet()
	set.Entry = research.Condition{Op: "and", Children: []research.Condition{set.Entry,
		{Op: "gt", Left: research.Operand{Field: "taiex_close"}, Right: research.Operand{Field: "taiex_sma20"}}}}
	d := research.DefaultDefinition()
	d.HoldDays, d.MaxPositions, d.Allocation = 3, 2, .4
	d.Sets = []research.ConditionSet{set}
	trades, rid, f := matchWholeSeries(t, d)
	ctx := context.Background()
	const above = `(SELECT (payload->>'close')::float > (SELECT avg((payload->>'close')::float) FROM (SELECT payload FROM market_bars WHERE product='TAIEX' AND source_kind='official' AND trading_date<=b.trading_date ORDER BY trading_date DESC LIMIT 20) w)
		FROM market_bars b WHERE product='TAIEX' AND source_kind='official' AND trading_date=$1::date)`
	var buys, below int
	rows, err := f.app.S.DB.Query(ctx, `SELECT x->>'signal' FROM backtest_steps s, jsonb_array_elements(s.trades) x WHERE s.run_id=$1 AND x->>'side'='buy'`, rid)
	if err != nil {
		t.Fatal(err)
	}
	signals := []string{}
	for rows.Next() {
		var day string
		rows.Scan(&day)
		signals = append(signals, day)
	}
	rows.Close()
	for _, day := range signals {
		var up bool
		if err := f.app.S.DB.QueryRow(ctx, `SELECT `+above, day).Scan(&up); err != nil {
			t.Fatal(day, err)
		}
		if !up {
			t.Fatal("bought on a signal with the index below its average", day)
		}
		buys++
	}
	f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM calendar c WHERE is_open AND date BETWEEN '2026-06-01' AND '2026-10-30' AND NOT `+strings.Replace(above, "$1::date", "c.date", 1)).Scan(&below)
	if buys == 0 || below == 0 {
		t.Fatal("the condition should buy on some days and not on others", buys, below)
	}
	// A stored day's entry evidence shows the index's close that day.
	var stored, matched int
	f.app.S.DB.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE (x.payload->'entry'->'children'->1->>'left')::float=(SELECT (payload->>'close')::float FROM market_bars WHERE product='TAIEX' AND source_kind='official' AND trading_date=x.date))
		FROM backtest_bars x WHERE x.run_id=$1 AND x.kind='daily' AND x.payload->'entry'->'children'->1 ? 'left'`, rid).Scan(&stored, &matched)
	if stored == 0 || matched != stored {
		t.Fatal("the stored evidence should show the index's close", stored, matched)
	}

	// The preflight wants the index's close on every open day, and an
	// average's days before the start.
	inspect := func(start string) []research.Missing {
		t.Helper()
		p, err := research.Inspect(ctx, f.app.S, d, start, "2026-10-30")
		if err != nil {
			t.Fatal(err)
		}
		out := []research.Missing{}
		for _, m := range p.Missing {
			if m.Dataset == "加權指數正式日線" {
				out = append(out, m)
			}
		}
		return out
	}
	if m := inspect("2026-06-01"); len(m) != 0 {
		t.Fatal(m)
	}
	if m := inspect("2026-03-16"); len(m) != 1 || m[0].Count != 9 || !strings.Contains(m[0].Reason, "20 日均線") {
		t.Fatal("ten closes before 03-16 are not 19", m)
	}
	f.sql(t, `DELETE FROM market_bars WHERE product='TAIEX' AND source_kind='official' AND trading_date='2026-07-15'`)
	if m := inspect("2026-06-01"); len(m) != 1 || m[0].Count != 1 || m[0].Start != "2026-07-15" {
		t.Fatal(m)
	}
	if p, _ := research.InspectVersion(ctx, f.app.S, d, "2026-06-01", "2026-10-30", research.DelistingEngineVersion); p.Ready {
		t.Fatal("v17 cannot read the market")
	}
	t.Logf("%d trades, %d purchases, %d days below the average", len(trades), buys, below)
}
