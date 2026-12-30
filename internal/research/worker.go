package research

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
	"math"
	"sort"
	"time"
	"twstock/internal/jobs"
	"twstock/internal/store"
)

type Worker struct{ S *store.Store }
type manifest struct {
	Definition  Definition   `json:"definition"`
	Instruments []Instrument `json:"instruments"`
	Captured    int          `json:"captured"`
	Prepared    bool         `json:"prepared"`
	Start       string       `json:"start"`
	End         string       `json:"end"`
	Engine      string       `json:"engine"`
}

func (w Worker) Run(ctx context.Context) error {
	conn, e := w.S.DB.Acquire(ctx)
	if e != nil {
		return e
	}
	defer conn.Release()
	var locked bool
	if e = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(7712305, hashtext(current_schema()))").Scan(&locked); e != nil {
		return e
	}
	if !locked {
		return fmt.Errorf("回測 worker 已在執行")
	}
	defer conn.Exec(context.Background(), "SELECT pg_advisory_unlock(7712305, hashtext(current_schema()))")
	_, e = w.S.DB.Exec(ctx, `UPDATE jobs SET state='queued',lease_until=NULL WHERE kind='backtest' AND state='running'`)
	if e != nil {
		return e
	}
	for ctx.Err() == nil {
		if e = w.nextOfBatches(ctx); e != nil && ctx.Err() == nil {
			log.Printf("backtest comparisons: %v", e)
		}
		var jid, rid int64
		e = w.S.DB.QueryRow(ctx, `UPDATE jobs SET state='running',updated_at=now() WHERE id=(SELECT id FROM jobs WHERE kind='backtest' AND state IN ('queued','waiting') AND next_run<=now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,(params->>'run_id')::bigint`).Scan(&jid, &rid)
		if e == nil {
			if e = w.step(ctx, jid, rid); e != nil && ctx.Err() == nil {
				log.Printf("backtest %d: %v", rid, e)
				w.S.DB.Exec(ctx, `UPDATE jobs SET state='needs_input',message=$2,updated_at=now() WHERE id=$1 AND state='running'`, jid, e.Error())
			}
			continue
		}
		if !errors.Is(e, pgx.ErrNoRows) {
			log.Printf("backtest claim: %v", e)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(2 * time.Second):
		}
	}
	return nil
}
func (w Worker) active(ctx context.Context, jid int64) bool {
	var state string
	return w.S.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, jid).Scan(&state) == nil && state == "running"
}
func (w Worker) step(ctx context.Context, jid, rid int64) error {
	var start, end, version string
	var definition, snapshot, checkpoint, params []byte
	e := w.S.DB.QueryRow(ctx, `SELECT b.start_date::text,b.end_date::text,v.definition,b.snapshot,b.checkpoint,j.params,b.engine_version FROM backtests b JOIN strategy_versions v ON v.id=b.version_id JOIN jobs j ON j.id=b.job_id WHERE b.id=$1`, rid).Scan(&start, &end, &definition, &snapshot, &checkpoint, &params, &version)
	if e != nil {
		return e
	}
	var d Definition
	if e = json.Unmarshal(definition, &d); e != nil {
		return e
	}
	var m manifest
	json.Unmarshal(snapshot, &m)
	if !supportedEngine(version) {
		return fmt.Errorf("不支援此回測記錄的計算版本")
	}
	if m.Engine != "" && m.Engine != version {
		return fmt.Errorf("回測快照與執行版本不一致")
	}
	if len(snapshot) == 0 && screenedPool(version) && d.Screen != nil {
		// A pool following a 快速選股 template: screen it first; the data
		// checked, filled and captured are those of the stocks it selected.
		if d.Screen.Definition == nil {
			return fmt.Errorf("此版本缺少選股範本內容，請重新發布策略")
		}
		done, e := w.screenPool(ctx, jid, rid, *d.Screen.Definition, start, end, version)
		if e != nil || !done {
			return e
		}
		candidates, e := w.poolCandidates(ctx, rid)
		if e != nil {
			return e
		}
		d.Symbols = []string{}
		if len(candidates) > 0 {
			scope := d
			scope.Symbols = candidates
			tradable, e := Universe(ctx, w.S, scope, start, end)
			if e != nil {
				return e
			}
			for _, inst := range tradable {
				d.Symbols = append(d.Symbols, inst.Symbol)
			}
		}
		if len(d.Symbols) == 0 {
			return fmt.Errorf("選股範本在回測期間沒有選出任何可交易的上市、上櫃股票，無法回測")
		}
	}
	if len(snapshot) == 0 {
		pf, e := InspectVersion(ctx, w.S, d, start, end, version)
		if e != nil {
			return e
		}
		b, _ := json.Marshal(pf)
		if _, e = w.S.DB.Exec(ctx, `UPDATE backtests SET preflight=$2 WHERE id=$1`, rid, b); e != nil {
			return e
		}
		if !pf.Ready {
			var p map[string]any
			json.Unmarshal(params, &p)
			queued := 0
			if p["fill_missing"] == true && p["dependencies"] == nil {
				var permitted bool
				if e = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM jobs j JOIN users u ON u.id=j.created_by WHERE j.id=$1 AND u.role='admin' AND u.status='active')`, jid).Scan(&permitted); e != nil {
					return e
				}
				if !permitted {
					return fmt.Errorf("補抓權限已失效；請使用現有資料重新建立回測")
				}
				ids := []int64{}
				var owner int64
				if e = w.S.DB.QueryRow(ctx, `SELECT created_by FROM jobs WHERE id=$1`, jid).Scan(&owner); e != nil {
					return e
				}
				for _, miss := range pf.Missing {
					if !miss.Downloadable {
						continue
					}
					id, e := jobs.QueueDatasets(ctx, w.S, jobs.Params{Symbols: []string{miss.Symbol}, Datasets: []string{miss.Dataset}, Start: miss.Start, End: miss.End, Purpose: "backtest"}, &owner)
					if e != nil {
						return e
					}
					ids = append(ids, id)
					queued++
				}
				p["dependencies"] = ids
				pb, _ := json.Marshal(p)
				if _, e = w.S.DB.Exec(ctx, `UPDATE jobs SET params=$2 WHERE id=$1`, jid, pb); e != nil {
					return e
				}
			}
			if p["dependencies"] != nil || queued > 0 {
				var pending int
				w.S.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE id IN (SELECT jsonb_array_elements_text(params->'dependencies')::bigint FROM jobs WHERE id=$1) AND state IN ('running','queued','waiting','paused')`, jid).Scan(&pending)
				if pending > 0 {
					_, e = w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '60 seconds',message=$2 WHERE id=$1 AND state='running'`, jid, fmt.Sprintf("等待 %d 個資料補抓工作；缺漏明細見回測報告", pending))
					return e
				}
			}
			return fmt.Errorf("資料尚未符合正式回測條件：%d 項缺漏，請查看回測資料檢查", len(pf.Missing))
		}
		instruments, e := Universe(ctx, w.S, d, start, end)
		if e != nil {
			return e
		}
		m = manifest{Definition: d, Instruments: instruments, Start: start, End: end, Engine: version}
		b, _ = json.Marshal(m)
		if _, e = w.S.DB.Exec(ctx, `UPDATE backtests SET snapshot=$2 WHERE id=$1`, rid, b); e != nil {
			return e
		}
	}
	// Capture each symbol atomically; interruption resumes at the first unsaved symbol.
	// A screened pool (research-v15) captures its candidates eight at a time.
	screened := screenedPool(version) && d.Screen != nil
	var pools map[string]map[string]bool
	if screened {
		if pools, e = w.poolDays(ctx, rid); e != nil {
			return e
		}
		if done, e := w.captureAll(ctx, jid, rid, d, &m, start, end, version, pools); e != nil || !done {
			return e
		}
	}
	for m.Captured < len(m.Instruments) {
		if !w.active(ctx, jid) {
			return nil
		}
		inst := m.Instruments[m.Captured]
		data, meta, e := snapshotRows(ctx, w.S, rid, d, inst, start, end, version, nil)
		if e != nil {
			return e
		}
		tx, e := w.S.DB.Begin(ctx)
		if e != nil {
			return e
		}
		saveErr := func() error {
			if _, e = tx.CopyFrom(ctx, pgx.Identifier{"backtest_bars"}, []string{"run_id", "symbol", "kind", "date", "key", "payload"}, pgx.CopyFromRows(data)); e != nil {
				return e
			}
			if _, e = tx.Exec(ctx, `INSERT INTO backtest_inputs(run_id,symbol,payload) VALUES($1,$2,$3)`, rid, inst.Symbol, meta); e != nil {
				return e
			}
			m.Captured++
			mb, _ := json.Marshal(m)
			if _, e = tx.Exec(ctx, `UPDATE backtests SET snapshot=$2 WHERE id=$1`, rid, mb); e != nil {
				return e
			}
			_, e = tx.Exec(ctx, `UPDATE jobs SET total=$2,done=$3,message=$4,updated_at=now() WHERE id=$1`, jid, len(m.Instruments), m.Captured, fmt.Sprintf("保存可重現輸入快照 %d/%d", m.Captured, len(m.Instruments)))
			return e
		}()
		if saveErr != nil {
			tx.Rollback(ctx)
			return saveErr
		}
		if e = tx.Commit(ctx); e != nil {
			return e
		}
	}
	p := NewPortfolio(d)
	if len(checkpoint) > 2 {
		if e = json.Unmarshal(checkpoint, &p); e != nil {
			return e
		}
	}
	p.SuspensionWindows, p.UntradedDays, p.CorporateActions = suspensionWindows(version), untradedDays(version), corporateActions(version)
	p.ConditionSets, p.ExitConditions = conditionSets(version), exitConditions(version)
	p.ScreenedPool = screened
	p.CorporateTerms = corporateTerms(version)
	p.HoldAndAdd = holdAndAdd(version)
	p.DelistingDays = delistingDays(version)
	p.IntradayConditions = intradayConditions(version) && d.Type != "intraday"
	// A held stock's take-profit and stop-loss conditions read back up to
	// riskBars bars: the steps hand them its recent bars (history).
	riskBars := 0
	if p.ExitConditions {
		riskBars = positionBars(d, d.ConditionSets())
	}
	history := map[string][]Bar{}
	days, e := w.S.JSON(ctx, `SELECT jsonb_build_object('date',date) FROM (SELECT DISTINCT date FROM backtest_bars WHERE run_id=$1 AND kind='daily')d ORDER BY date`, rid)
	if e != nil {
		return e
	}
	// The stocks' events, read once: every step hands them to its inputs.
	eventRows, e := w.S.JSON(ctx, `SELECT jsonb_build_object('symbol',symbol,'events',payload->'events') FROM backtest_inputs WHERE run_id=$1`, rid)
	if e != nil {
		return e
	}
	events := map[string][]Event{}
	for _, r := range eventRows {
		var list []Event
		b, _ := json.Marshal(r["events"])
		json.Unmarshal(b, &list)
		events[text(r["symbol"])] = list
	}
	for index, row := range days {
		date := text(row["date"])
		if date <= p.Last {
			continue
		}
		if !w.active(ctx, jid) {
			return nil
		}
		raw, e := w.S.JSON(ctx, `SELECT jsonb_build_object('symbol',symbol,'kind',kind,'payload',payload) FROM backtest_bars WHERE run_id=$1 AND date=$2 ORDER BY key,symbol`, rid, date)
		if e != nil {
			return e
		}
		inputs := map[string]Input{}
		signals := map[string][]Bar{}
		for _, r := range raw {
			symbol := text(r["symbol"])
			in := inputs[symbol]
			b, _ := json.Marshal(r["payload"])
			var bar Bar
			if e = json.Unmarshal(b, &bar); e != nil {
				return e
			}
			in.Instrument = Instrument{Symbol: symbol, Kind: bar.Kind, Market: bar.Market}
			switch text(r["kind"]) {
			case "daily":
				in.Daily = append(in.Daily, bar)
			case "minute":
				in.Minutes = append(in.Minutes, bar)
			case "signal":
				signals[symbol] = append(signals[symbol], bar)
			}
			inputs[symbol] = in
		}
		for symbol, list := range events {
			in := inputs[symbol]
			in.Events = list
			inputs[symbol] = in
		}
		if riskBars > 0 {
			for symbol := range p.readsBack(inputs) {
				if _, ok := history[symbol]; !ok {
					if history[symbol], e = w.recentBars(ctx, rid, symbol, date, riskBars); e != nil {
						return e
					}
				}
				in := inputs[symbol]
				in.Daily = append(append([]Bar(nil), history[symbol]...), in.Daily...)
				inputs[symbol] = in
				history[symbol] = in.Daily[max(0, len(in.Daily)-riskBars):]
			}
		}
		var result Step
		if d.Type == "intraday" {
			result = IntradayStep(&p, d, inputs, signals, date)
		} else {
			result = DailyStep(&p, d, inputs, date)
		}
		for symbol := range history {
			if _, held := p.Positions[symbol]; !held {
				delete(history, symbol)
			}
		}
		pb, _ := json.Marshal(p)
		eq, _ := json.Marshal(result.Equity)
		tr, _ := json.Marshal(result.Trades)
		di, _ := json.Marshal(result.Diagnostics)
		tx, e := w.S.DB.Begin(ctx)
		if e != nil {
			return e
		}
		_, e = tx.Exec(ctx, `INSERT INTO backtest_steps(run_id,step_key,equity,trades,diagnostics) VALUES($1,$2,$3,$4,$5)`, rid, date, eq, tr, di)
		if e == nil {
			_, e = tx.Exec(ctx, `UPDATE backtests SET checkpoint=$2 WHERE id=$1`, rid, pb)
		}
		if e == nil {
			_, e = tx.Exec(ctx, `UPDATE jobs SET done=$2,total=$3,message=$4,updated_at=now() WHERE id=$1`, jid, index+1, len(days), "回測至 "+date)
		}
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		if e = tx.Commit(ctx); e != nil {
			return e
		}
		if p.Failed {
			break
		}
	}
	return w.complete(ctx, jid, rid, d, p, version)
}
func (w Worker) complete(ctx context.Context, jid, rid int64, d Definition, p Portfolio, version string) error {
	rows, e := w.S.JSON(ctx, `SELECT jsonb_build_object('equity',equity,'trades',trades) FROM backtest_steps WHERE run_id=$1 ORDER BY step_key`, rid)
	if e != nil {
		return e
	}
	perf := Performance{TotalReturn: p.Equity()/d.InitialCash - 1, Fees: p.Fees, OpenPositions: len(p.Positions), Complete: !p.Failed}
	returns := []float64{}
	previous := d.InitialCash
	wins, profit, loss, days := 0., 0., 0., 0.
	for _, r := range rows {
		eq := r["equity"].(map[string]any)
		value := number(eq["equity"])
		if previous > 0 {
			returns = append(returns, value/previous-1)
		}
		previous = value
		perf.MaxDrawdown = math.Min(perf.MaxDrawdown, number(eq["drawdown"]))
		trades, _ := r["trades"].([]any)
		for _, t := range trades {
			trade := t.(map[string]any)
			if text(trade["side"]) != "sell" {
				continue
			}
			perf.ClosedTrades++
			v := number(trade["profit"])
			days += number(trade["held_days"])
			if v > 0 {
				wins++
				profit += v
			} else {
				loss -= v
			}
		}
	}
	if len(rows) > 1 && p.Equity() > 0 {
		perf.AnnualReturn = ptr(math.Pow(p.Equity()/d.InitialCash, 252/float64(len(rows))) - 1)
	}
	if len(returns) > 1 {
		avg := mean(returns)
		variance := 0.
		for _, v := range returns {
			variance += (v - avg) * (v - avg)
		}
		sd := math.Sqrt(variance / float64(len(returns)-1))
		if sd > 0 {
			perf.Sharpe = ptr(avg / sd * math.Sqrt(252))
		}
	}
	if perf.ClosedTrades > 0 {
		perf.WinRate = ptr(wins / float64(perf.ClosedTrades))
		perf.AverageHeldDays = ptr(days / float64(perf.ClosedTrades))
	}
	if loss > 0 {
		perf.ProfitFactor = ptr(profit / loss)
	}
	body, _ := json.Marshal(map[string]any{"performance": perf, "positions": p.Positions, "receivables": p.Receivables, "engine_version": version, "historical_basis": "公告時點與來源修訂分開；內容依保存修訂重建", "sharpe_basis": "日淨值報酬、252交易日年化、無風險利率0"})
	state, message := "completed", "回測完成，輸入快照與交易紀錄已保存"
	if p.Failed {
		state = "completed_with_errors"
		message = "交易未完成或必要資料／條件值不足；結果不可視為完整績效"
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `UPDATE backtests SET result=$2,completed_at=now() WHERE id=$1`, rid, body); e != nil {
		return e
	}
	if _, e = tx.Exec(ctx, `UPDATE jobs SET state=$2,message=$3,report=$4,updated_at=now() WHERE id=$1 AND state='running'`, jid, state, message, body); e != nil {
		return e
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	if p.ScreenedPool {
		if e = w.slimPool(ctx, rid); e != nil {
			log.Printf("backtest %d: slimming its snapshot: %v", rid, e)
		}
	}
	return nil
}

// positionBars is how many bars the sets' position conditions read back, none
// without one.
func positionBars(d Definition, sets []ResolvedSet) int {
	n := 0
	for _, set := range sets {
		for _, rc := range set.positionConditions() {
			n = max(n, conditionWindow(d, rc.Condition)+2)
		}
	}
	return n
}

// readsBack are the stocks whose position conditions the day may judge: those
// held, and those it may buy, by an order of the day before or at a time of
// the day, whose conditions its close already judges.
func (p *Portfolio) readsBack(inputs map[string]Input) map[string]bool {
	out := map[string]bool{}
	for symbol := range p.Positions {
		out[symbol] = true
	}
	for symbol, o := range p.Pending {
		if !o.Sell {
			out[symbol] = true
		}
	}
	for symbol, in := range inputs {
		for _, b := range in.Daily {
			for _, r := range b.Timed {
				if r.Kind == "entry" && r.Result != nil && r.Result.Result != nil && *r.Result.Result {
					out[symbol] = true
				}
			}
		}
	}
	return out
}

// recentBars are a stock's last n daily bars of the snapshot before date,
// those from before the backtest's first day (kind before) among them,
// oldest first.
func (w Worker) recentBars(ctx context.Context, rid int64, symbol, date string, n int) ([]Bar, error) {
	rows, err := w.S.JSON(ctx, `SELECT jsonb_build_object('payload',payload) FROM (SELECT date,payload FROM backtest_bars WHERE run_id=$1 AND symbol=$2 AND kind IN ('daily','before') AND date<$3::date ORDER BY date DESC LIMIT $4) x ORDER BY date`, rid, symbol, date, n)
	if err != nil {
		return nil, err
	}
	bars := make([]Bar, 0, len(rows))
	for _, r := range rows {
		b, _ := json.Marshal(r["payload"])
		var bar Bar
		if err = json.Unmarshal(b, &bar); err != nil {
			return nil, err
		}
		bars = append(bars, bar)
	}
	return bars, nil
}

// snapshotRows loads a stock's input and makes its snapshot: the rows of
// backtest_bars, each bar with its sets' entry, exit and rank and the marks
// the steps read, and its backtest_inputs payload. pool, for a screened pool
// (research-v15), holds the days the template selected the stock: entries
// are kept on those days alone, and the rows are lean (no field details,
// the sources summed up).
func snapshotRows(ctx context.Context, s *store.Store, rid int64, d Definition, inst Instrument, start, end, version string, pool map[string]bool) ([][]any, []byte, error) {
	in, e := LoadVersion(ctx, s, d, inst, start, end, version)
	if e != nil {
		return nil, nil, e
	}
	sig := []Bar{}
	if d.Type == "intraday" {
		sig = MinuteSignals(in, d)
	}
	// The windows reach as far back as the longest of the sets' conditions.
	entryReachOf, exitReachOf := []Condition{{Left: d.Sort}}, []Condition{}
	sets := []ResolvedSet{{Entry: d.Entry, Exit: d.Exit}}
	if conditionSets(version) {
		sets = d.ConditionSets()
	}
	for _, set := range sets {
		entryReachOf, exitReachOf = append(entryReachOf, set.Entry), append(exitReachOf, set.Exit)
		if exitConditions(version) {
			for _, rc := range set.positionConditions() {
				exitReachOf = append(exitReachOf, rc.Condition)
			}
		}
	}
	entryReach, exitReach := suspensionReach(d, entryReachOf...), suspensionReach(d, exitReachOf...)
	// research-v19: each day's 盤中價 values and where an order decided at
	// each time fills; the sets' 盤中價 entries and exits are judged on them.
	var timed *strategyIntraday
	var dayValues map[string]map[string]any
	var dayInfo map[string]map[string]ChipFieldInfo
	if intradayConditions(version) && d.Type != "intraday" {
		if timed = intradayOfStrategy(sets); timed != nil {
			dates := []string{}
			for _, b := range in.Daily {
				if b.Date >= start && b.Date <= end {
					dates = append(dates, b.Date)
				}
			}
			days, e := IntradayTradingDays(ctx, s.DB, start, end)
			if e != nil {
				return nil, nil, e
			}
			var fills map[string]map[string]IntradayFill
			if dayValues, dayInfo, fills, e = LoadIntradayTrading(ctx, s.DB, inst.Symbol, dates, days, timed.operands, timed.times, nil); e != nil {
				return nil, nil, e
			}
			for i := range in.Daily {
				if f, ok := fills[in.Daily[i].Date]; ok {
					in.Daily[i].Fills = f
				}
			}
		}
	}
	// The take-profit and stop-loss conditions are judged in the steps,
	// a held stock's recent bars at hand: they keep the values they read.
	riskKeys := map[string]bool{}
	if exitConditions(version) {
		for _, set := range sets {
			for _, rc := range set.positionConditions() {
				valueKeys(rc.Condition, riskKeys)
			}
		}
	}
	listing := newListings(version) && listedAt(inst.Listed, in.Daily)
	// The position conditions of the first days read back past the start.
	back := 0
	if recentBars(version) {
		back = positionBars(d, sets)
	}
	data := [][]any{}
	add := func(kind string, bars []Bar, calculate bool) {
		first := sort.Search(len(bars), func(i int) bool { return bars[i].Date >= start })
		for i, b := range bars {
			before := b.Date < start
			if before && (kind != "daily" || i < first-back) || b.Date > end {
				continue
			}
			row, calculate := kind, calculate && !before
			if before {
				row = "before"
			}
			if calculate {
				en, ex := Evaluate(d.Entry, bars, i), Evaluate(d.Exit, bars, i)
				b.Entry = &en
				b.Exit = &ex
				for _, set := range sets[1:] {
					en, ex := Evaluate(set.Entry, bars, i), Evaluate(set.Exit, bars, i)
					b.Sets = append(b.Sets, SetResult{Entry: &en, Exit: &ex})
				}
				if rank, ok := num(Value(bars, i, d.Sort)); ok {
					b.Rank = &rank
				}
				if timed != nil && kind == "daily" {
					b.Timed = judgeIntraday(d, sets, bars, i, dayValues[b.Date], dayInfo[b.Date])
				}
			}
			v := map[string]any{}
			for _, key := range []string{"limit_up", "limit_down", "daytrade_eligible", "suspended", "terminated", "tax_classification"} {
				v[key] = b.Values[key]
			}
			if i > 0 {
				v["previous_volume"] = bars[i-1].Volume
				v["previous_amount"] = bars[i-1].Amount
			}
			if calculate && b.Rank == nil && operandNoBase(bars, i, d.Sort) {
				v[rankNoBaseMark] = true
			}
			// The steps read this day alone: mark a suspension in the
			// conditions' reach from the whole history.
			if calculate && suspensionWindows(version) {
				if b.Values[unpublishedMark] == true {
					v[unpublishedMark] = true
				}
				for _, mark := range []string{brokerlessMark, banklessMark} {
					if markedWithin(bars, i, max(entryReach, exitReach), mark) {
						v[mark] = true
					}
				}
				if pausedWithin(bars, i, entryReach, untradedDays(version)) {
					v[entryWindowMark] = true
				}
				if pausedWithin(bars, i, exitReach, untradedDays(version)) {
					v[exitWindowMark] = true
				}
				// A stock listed within the range: its first bars
				// are fewer than the conditions read back.
				if kind == "daily" && listing && i < max(entryReach, exitReach) {
					v[listingWindowMark] = true
					if i < entryReach {
						v[entryWindowMark] = true
					}
					if i < exitReach {
						v[exitWindowMark] = true
					}
				}
			}
			if kind == "daily" {
				for key := range riskKeys {
					if value, ok := b.Values[key]; ok {
						v[key] = value
					}
				}
				// The steps judge held stocks' 盤中價 conditions on these.
				for key, value := range dayValues[b.Date] {
					v[key] = value
				}
				for key, info := range dayInfo[b.Date] {
					v[intradayReasonKey(key)] = info.Reason
				}
			}
			b.Values = v
			if pool != nil {
				// A screened pool: entries only on the days selected,
				// and no field details (the conditions' are inside).
				if kind == "daily" && calculate {
					b.Pool = pool[b.Date]
					if !b.Pool {
						b.Entry, b.Rank = nil, nil
						for k := range b.Sets {
							b.Sets[k].Entry = nil
						}
					}
				}
				b.FieldInfo = growthInfo(b.FieldInfo)
			}
			payload, _ := json.Marshal(b)
			data = append(data, []any{rid, b.Symbol, row, b.Date, b.Key, payload})
		}
	}
	add("daily", in.Daily, d.Type != "intraday")
	add("minute", in.Minutes, false)
	add("signal", sig, true)
	in.Daily = nil
	in.Minutes = nil
	if pool != nil {
		in.Sources = summarizeSources(in.Sources)
	}
	meta, _ := json.Marshal(in)
	return data, meta, nil
}
