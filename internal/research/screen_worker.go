package research

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
	"slices"
	"sync"
	"time"
	"twstock/internal/store"
)

func needsPublications(d Definition) bool {
	for key := range NeededFields(d) {
		f, _ := FieldByID(key)
		if f.Frequency == "published" {
			return true
		}
	}
	return false
}
func ScreenDatasets(d Definition) []string {
	dependencies := map[string]string{"per": "TaiwanStockPER", "pbr": "TaiwanStockPER", "dividend_yield": "TaiwanStockPER", "market_value": "TaiwanStockMarketValue", "margin_balance": "TaiwanStockMarginPurchaseShortSale", "short_balance": "TaiwanStockMarginPurchaseShortSale", "margin_change": "TaiwanStockMarginPurchaseShortSale", "short_change": "TaiwanStockMarginPurchaseShortSale", "foreign_holding": "TaiwanStockShareholding", "lending": "TaiwanStockSecuritiesLending", "bank_net": "TaiwanStockGovernmentBankBuySell", "daytrade_eligible": "TaiwanStockDayTrading"}
	out := []string{}
	seen := map[string]bool{}
	for key := range NeededFields(d) {
		if holderField(key) {
			dependencies[key] = "TaiwanStockHoldingSharesPer"
		}
		if ds := dependencies[key]; ds != "" && !seen[ds] {
			out = append(out, ds)
			seen[ds] = true
		}
	}
	return out
}

// PineScreener computes one stock of a Pine Screener run as the run's owner
// (internal/pinescreen). An error stops the run; a script that fails on a
// stock reports its status and diagnostic in the payload instead.
type PineScreener interface {
	Screen(ctx context.Context, owner int64, pine PineScreen, inst Instrument, date string) (status string, payload map[string]any, err error)
}

type ScreenWorker struct {
	S *store.Store
	// Pine is nil where the Pine engine is not installed.
	Pine PineScreener
}

// A finite window needs only its dependency span. Recursive indicators and
// signed streaks retain the same 2000-day seed history as strategy preview.
func ScreenLookback(d Definition) int {
	recursive := map[string]bool{"ema": true, "k": true, "d": true, "dif": true, "osc": true, "macd_signal": true, "rsi": true, "atr": true, "foreign_days": true, "trust_days": true, "dealer_days": true, "broker_days": true}
	for key := range NeededFields(d) {
		if recursive[key] {
			return 0
		}
	}
	maxBars := 21
	operand := func(o Operand, extra int) {
		if o.Field == "" {
			return
		}
		f, _ := FieldByID(o.Field)
		n := f.Warmup
		if o.Period > 0 {
			n = o.Period
		}
		if o.Field == "boll_bull_horn" || o.Field == "boll_bear_horn" {
			n = 21 + d.HornLookback
		}
		if o.Window > 0 {
			n += o.Window - 1
		}
		n += o.Lag + extra + 1
		if n > maxBars {
			maxBars = n
		}
	}
	var visit func(Condition, int)
	visit = func(c Condition, extra int) {
		if c.Op == "count" || c.Op == "consecutive" {
			extra += c.Window - 1
		}
		operand(c.Left, extra)
		operand(c.Right, extra)
		for _, ch := range c.Children {
			visit(ch, extra)
		}
	}
	visit(d.Entry, 0)
	operand(d.Sort, 0)
	return maxBars
}

// A run computes screenWorkers stocks at once and saves its results
// screenBatch at a time; the worker runs screenJobs runs at once, so a short
// screen does not wait behind a long one.
const (
	screenWorkers = 8
	screenJobs    = 2
	screenBatch   = 200
)

func (w ScreenWorker) Run(ctx context.Context) error {
	conn, e := w.S.DB.Acquire(ctx)
	if e != nil {
		return e
	}
	defer conn.Release()
	var locked bool
	if e = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(7712306, hashtext(current_schema()))`).Scan(&locked); e != nil {
		return e
	}
	if !locked {
		return fmt.Errorf("選股 worker 已在執行")
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock(7712306, hashtext(current_schema()))`)
	if _, e = w.S.DB.Exec(ctx, `UPDATE jobs SET state='queued' WHERE kind='screening' AND state='running'`); e != nil {
		return e
	}
	var wg sync.WaitGroup
	for range screenJobs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.claim(ctx)
		}()
	}
	wg.Wait()
	return nil
}

func (w ScreenWorker) claim(ctx context.Context) {
	for ctx.Err() == nil {
		var jid, rid int64
		e := w.S.DB.QueryRow(ctx, `UPDATE jobs SET state='running',updated_at=now() WHERE id=(SELECT id FROM jobs WHERE kind='screening' AND state IN ('queued','waiting') AND next_run<=now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,(params->>'run_id')::bigint`).Scan(&jid, &rid)
		if e == nil {
			if e = w.Step(ctx, jid, rid); e != nil && ctx.Err() == nil {
				log.Printf("screening %d: %v", rid, e)
				w.S.DB.Exec(ctx, `UPDATE jobs SET state='needs_input',message=$2,updated_at=now() WHERE id=$1 AND state='running'`, jid, "選股執行失敗，可重試："+e.Error())
			}
			continue
		}
		if e != pgx.ErrNoRows {
			log.Printf("screening claim: %v", e)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
}

func (w ScreenWorker) Step(ctx context.Context, jid, rid int64) error {
	var d ScreenDefinition
	var version string
	var owner int64
	var live bool
	if err := w.S.DB.QueryRow(ctx, `SELECT definition,engine_version,user_id,intraday FROM screening_runs WHERE id=$1 AND job_id=$2 AND completed_at IS NULL`, rid, jid).Scan(&d, &version, &owner, &live); err != nil {
		return err
	}
	if d.Pine != nil && w.Pine == nil {
		return fmt.Errorf("本機選股服務未安裝 Pine 執行環境")
	}
	rows, err := w.S.DB.Query(ctx, `SELECT date::text FROM screening_run_days WHERE run_id=$1 AND completed_at IS NULL ORDER BY date`, rid)
	if err != nil {
		return err
	}
	dates, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	if d.Pine != nil {
		if running, err := w.stepPine(ctx, jid, rid, d, owner, dates); err != nil || !running {
			return err
		}
	} else if len(d.TextScripts()) > 0 {
		if finished, err := w.stepTexts(ctx, jid, rid, d, version, dates); err != nil || !finished {
			return err
		}
	} else {
		intraday, err := w.intradayContext(ctx, rid, d, dates, live)
		if err != nil {
			return err
		}
		if running, err := w.screenStocks(ctx, jid, rid, d, version, intraday, everyStock); err != nil || !running {
			return err
		}
		if running, err := w.completeDays(ctx, jid, rid, dates); err != nil || !running {
			return err
		}
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	tag, e := tx.Exec(ctx, `UPDATE jobs SET state='completed',done=total,message='選股完成；缺漏請查看未知分類與個股說明',updated_at=now() WHERE id=$1 AND state='running'`, jid)
	if e != nil {
		return e
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	if _, e = tx.Exec(ctx, `UPDATE screening_runs SET completed_at=now() WHERE id=$1`, rid); e != nil {
		return e
	}
	// What its scripts wrote is in the results now.
	if _, e = tx.Exec(ctx, `DELETE FROM screening_texts WHERE run_id=$1`, rid); e != nil {
		return e
	}
	return tx.Commit(ctx)
}

// completeDays marks the days done; running is false where the job stopped.
func (w ScreenWorker) completeDays(ctx context.Context, jid, rid int64, dates []string) (running bool, err error) {
	for _, date := range dates {
		tag, err := w.S.DB.Exec(ctx, `UPDATE screening_run_days SET completed_at=now() WHERE run_id=$1 AND date=$2
			AND EXISTS(SELECT 1 FROM jobs WHERE id=$3 AND state='running' FOR UPDATE)`, rid, date, jid)
		if err != nil || tag.RowsAffected() == 0 {
			return false, err
		}
	}
	return true, nil
}

// stepPine runs a Pine Screener a date and a stock at a time: its engine runs
// one stock at a time. running is false where the job stopped.
func (w ScreenWorker) stepPine(ctx context.Context, jid, rid int64, d ScreenDefinition, owner int64, dates []string) (running bool, err error) {
	for _, date := range dates {
		rows, err := w.S.DB.Query(ctx, `SELECT stock FROM screening_run_days d, jsonb_array_elements(d.universe) WITH ORDINALITY AS u(stock,ord)
			WHERE d.run_id=$1 AND d.date=$2 AND NOT EXISTS (
				SELECT 1 FROM screening_results r WHERE (r.run_id,r.date)=(d.run_id,d.date) AND r.symbol=stock->>'symbol'
			) ORDER BY ord`, rid, date)
		if err != nil {
			return false, err
		}
		stocks, err := pgx.CollectRows(rows, pgx.RowTo[Instrument])
		if err != nil {
			return false, err
		}
		for _, inst := range stocks {
			status := "unknown"
			result := map[string]any{"symbol": inst.Symbol, "name": inst.Name, "market": inst.Market, "error": "查無此股票"}
			if inst.Market != "unknown" {
				if status, result, err = w.Pine.Screen(ctx, owner, *d.Pine, inst, date); err != nil {
					return false, err
				}
			}
			result["status"], result["sort_value"] = status, nil
			held := screenResult{date: date, symbol: inst.Symbol}
			if err = held.hold(result); err != nil {
				return false, err
			}
			if running, err := w.save(ctx, jid, rid, []screenResult{held}); err != nil || !running {
				return false, err
			}
		}
		tag, err := w.S.DB.Exec(ctx, `UPDATE screening_run_days SET completed_at=now() WHERE run_id=$1 AND date=$2
			AND EXISTS(SELECT 1 FROM jobs WHERE id=$3 AND state='running' FOR UPDATE)`, rid, date, jid)
		if err != nil || tag.RowsAffected() == 0 {
			return false, err
		}
	}
	return true, nil
}

type screenItem struct {
	date string
	inst Instrument
}
type screenResult struct {
	date, symbol string
	status       string
	sort         *float64
	// payload is the result as it is stored.
	payload string
	// waits are the scripts the stock's result waits for instead: it has no
	// payload yet.
	waits []string
}

// hold makes the payload ready to store: by whoever computed it, as one
// goroutine saves for all of them.
func (r *screenResult) hold(payload map[string]any) error {
	r.status, _ = payload["status"].(string)
	switch v := payload["sort_value"].(type) {
	case nil:
	case float64:
		r.sort = &v
	case int64: // by paid-in capital
		n := float64(v)
		r.sort = &n
	default:
		return fmt.Errorf("排序值不是數字：%v", v)
	}
	b, err := json.Marshal(payload)
	r.payload = string(b)
	return err
}

// screenStocks computes every result the run still lacks, a stock at a time
// on all its dates, so a stock's rows are read once (ScreenLoader). running
// is false where the job stopped.
// screenIntraday is what a screening with 盤中價 fields reads them from:
// the operands, the market's trading days and, for a live run, today's quotes.
type screenIntraday struct {
	operands []Operand
	days     []string
	live     *IntradayLive
}

// intradayContext reads a screening's 盤中價 context once for all its stocks;
// nil if it reads none. A live run's quotes are read once and their time kept
// as the run's data time.
func (w ScreenWorker) intradayContext(ctx context.Context, rid int64, d ScreenDefinition, dates []string, live bool) (*screenIntraday, error) {
	if !d.HasIntraday() || len(dates) == 0 {
		return nil, nil
	}
	c := &screenIntraday{operands: intradayOperands(d.Condition, d.Sort)}
	days, err := IntradayTradingDays(ctx, w.S.DB, dates[0], dates[len(dates)-1])
	if err != nil {
		return nil, err
	}
	c.days = days
	if live {
		date := dates[len(dates)-1]
		if c.live, err = ReadIntradayLive(ctx, w.S.DB, date); err != nil {
			return nil, err
		}
		if !c.live.Time.IsZero() {
			if _, err = w.S.DB.Exec(ctx, `UPDATE screening_runs SET data_time=$2 WHERE id=$1 AND data_time IS NULL`, rid, c.live.Time); err != nil {
				return nil, err
			}
		}
		// The results list shows a live run's price, change and volume.
		for _, field := range []string{"intraday_price", "intraday_change", "intraday_volume_lots"} {
			if o := (Operand{Field: field, At: IntradayLatest}); !slices.Contains(c.operands, o) {
				c.operands = append(c.operands, o)
			}
		}
	}
	return c, nil
}

func (w ScreenWorker) screenStocks(ctx context.Context, jid, rid int64, d ScreenDefinition, version string, intraday *screenIntraday, which stockChoice) (running bool, err error) {
	rows, err := w.S.DB.Query(ctx, `SELECT d.date::text, u.stock FROM screening_run_days d, jsonb_array_elements(d.universe) WITH ORDINALITY AS u(stock,ord)
		WHERE d.run_id=$1 AND d.completed_at IS NULL AND NOT EXISTS (
			SELECT 1 FROM screening_results r WHERE (r.run_id,r.date)=(d.run_id,d.date) AND r.symbol=stock->>'symbol'
		)`+string(which)+` ORDER BY u.stock->>'symbol', d.date, ord`, rid)
	if err != nil {
		return false, err
	}
	stocks := [][]screenItem{}
	for rows.Next() {
		var it screenItem
		if err = rows.Scan(&it.date, &it.inst); err != nil {
			rows.Close()
			return false, err
		}
		if n := len(stocks); n > 0 && stocks[n-1][0].inst.Symbol == it.inst.Symbol {
			stocks[n-1] = append(stocks[n-1], it)
		} else {
			stocks = append(stocks, []screenItem{it})
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return false, err
	}
	if len(stocks) == 0 {
		return true, nil
	}
	texts := map[[2]string]map[string]*ScriptText{}
	if which == calculatedStocks {
		if texts, err = w.calculatedTexts(ctx, rid); err != nil {
			return false, err
		}
	}
	definition := d.Research()
	work, stop := context.WithCancel(ctx)
	defer stop()
	var mu sync.Mutex
	var failed error
	fail := func(e error) {
		mu.Lock()
		defer mu.Unlock()
		if failed == nil {
			failed = e
			stop()
		}
	}
	failure := func() error {
		mu.Lock()
		defer mu.Unlock()
		return failed
	}
	queue := make(chan []screenItem)
	results := make(chan screenResult, screenBatch)
	go func() {
		defer close(queue)
		for _, items := range stocks {
			select {
			case queue <- items:
			case <-work.Done():
				return
			}
		}
	}()
	var wg sync.WaitGroup
	for range screenWorkers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for items := range queue {
				loader := NewScreenLoader(w.S, items[0].inst.Symbol, items[len(items)-1].date)
				var values map[string]map[string]any
				var info map[string]map[string]ChipFieldInfo
				if intraday != nil && items[0].inst.Market != "unknown" {
					dates := make([]string, len(items))
					for k, it := range items {
						dates[k] = it.date
					}
					var err error
					if values, info, err = LoadIntraday(work, w.S.DB, items[0].inst.Symbol, dates, intraday.days, intraday.operands, intraday.live); err != nil {
						fail(err)
						return
					}
				}
				for _, it := range items {
					input := Input{Engine: version, Instrument: it.inst, Daily: []Bar{}, Sources: []map[string]any{}}
					if it.inst.Market != "unknown" {
						var err error
						if len(items) > 1 {
							input, err = loader.Load(work, definition, it.inst, it.date, version)
						} else {
							input, err = LoadScreenVersion(work, w.S, definition, it.inst, it.date, version)
						}
						if err != nil {
							fail(err)
							return
						}
					}
					input.Intraday, input.IntradayInfo = values, info
					input.Texts = texts[[2]string{it.date, it.inst.Symbol}]
					result := screenResult{date: it.date, symbol: it.inst.Symbol}
					payload := ScreenEvaluate(d, input, it.date)
					if waits, _ := payload["waits"].([]string); len(waits) > 0 {
						result.waits = waits
					} else if err := result.hold(payload); err != nil {
						fail(err)
						return
					}
					select {
					case results <- result:
					case <-work.Done():
						return
					}
				}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(results)
	}()
	running = true
	batch := []screenResult{}
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	flush := func() {
		if len(batch) == 0 || !running || failure() != nil {
			return
		}
		var err error
		if running, err = w.save(ctx, jid, rid, batch); err != nil {
			fail(err)
		} else if !running {
			stop()
		}
		batch = batch[:0]
	}
	for open := true; open; {
		select {
		case r, ok := <-results:
			if !ok {
				open = false
				break
			}
			batch = append(batch, r)
			if len(batch) >= screenBatch {
				flush()
			}
		case <-tick.C:
			flush()
		}
	}
	flush()
	if err := failure(); err != nil {
		return false, err
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	return running, nil
}

// save stores results and counts them, while the job still runs; running is
// false where it stopped.
func (w ScreenWorker) save(ctx context.Context, jid, rid int64, results []screenResult) (running bool, err error) {
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var id int64
	if err = tx.QueryRow(ctx, `SELECT id FROM jobs WHERE id=$1 AND state='running' FOR UPDATE`, jid).Scan(&id); err == pgx.ErrNoRows {
		return false, nil
	} else if err != nil {
		return false, err
	}
	var dates, symbols, statuses, payloads []string
	var sorts []*float64
	for _, r := range results {
		if r.waits != nil {
			if _, err = tx.Exec(ctx, `INSERT INTO screening_texts(run_id,date,symbol,script) SELECT $1,$2::date,$3,s FROM unnest($4::text[]) s ON CONFLICT DO NOTHING`,
				rid, r.date, r.symbol, r.waits); err != nil {
				return false, err
			}
			continue
		}
		dates, symbols, statuses = append(dates, r.date), append(symbols, r.symbol), append(statuses, r.status)
		sorts, payloads = append(sorts, r.sort), append(payloads, r.payload)
	}
	saved := int64(0)
	if len(dates) > 0 {
		tag, err := tx.Exec(ctx, `INSERT INTO screening_results(run_id,date,symbol,status,sort_value,payload)
			SELECT $1,r.date,r.symbol,r.status,r.sort_value,r.payload::jsonb FROM unnest($2::date[],$3::text[],$4::text[],$5::float8[],$6::text[]) AS r(date,symbol,status,sort_value,payload)
			ON CONFLICT DO NOTHING`, rid, dates, symbols, statuses, sorts, payloads)
		if err != nil {
			return false, err
		}
		saved = tag.RowsAffected()
	}
	last := results[len(results)-1]
	if _, err = tx.Exec(ctx, `UPDATE jobs SET done=done+$2,checkpoint=jsonb_build_object('date',$3::date,'last_symbol',$4::text),
		message='依本機正式資料逐日選股',updated_at=now() WHERE id=$1`, jid, saved, last.date, last.symbol); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
