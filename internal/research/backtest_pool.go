package research

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

// A backtest whose pool follows a 快速選股 template (research-v15) screens
// the template over its range first, as the screening page does, a stock at
// a time with every day it is in the template's scope, eight stocks at once.
// The days each stock was selected (backtest_screen_stocks) decide the days
// it is tried for entry; only the stocks ever selected are captured.

// poolDay is a stock's day in the template's scope: the day's index and the
// stock's instrument that day, as an index into its variants.
type poolDay struct{ date, variant int }

type poolStock struct {
	variants []Instrument
	days     []poolDay
}

// screenPool screens a backtest's template over its trading days. done is
// false when the job stopped running first; a later step resumes at the
// first stock without a row.
func (w Worker) screenPool(ctx context.Context, jid, rid int64, sd ScreenDefinition, start, end, version string) (done bool, err error) {
	var completed bool
	if err = w.S.DB.QueryRow(ctx, `SELECT completed_at IS NOT NULL FROM backtest_pools WHERE run_id=$1`, rid).Scan(&completed); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}
	if completed {
		return true, nil
	}
	if shared, err := w.sharePool(ctx, rid); err != nil || shared {
		return shared, err
	}
	dates, err := ScreenDates(ctx, w.S, start, end)
	if err != nil {
		return false, err
	}
	// The template's scope, day by day: the market, listing and capital of a
	// stock can change over the range.
	stocks := map[string]*poolStock{}
	variants := map[string]map[string]int{}
	scope := map[string]int{}
	for n, date := range dates {
		if n%20 == 0 {
			if !w.active(ctx, jid) {
				return false, nil
			}
			w.S.DB.Exec(ctx, `UPDATE jobs SET done=$2,total=$3,message=$4,updated_at=now() WHERE id=$1`, jid, n, len(dates), fmt.Sprintf("整理選股範圍 %d/%d 天", n, len(dates)))
		}
		instruments, err := ScreenUniverse(ctx, w.S.DB, sd, date, 0, nil)
		if err != nil {
			return false, err
		}
		scope[date] = len(instruments)
		for _, inst := range instruments {
			s := stocks[inst.Symbol]
			if s == nil {
				s = &poolStock{}
				stocks[inst.Symbol], variants[inst.Symbol] = s, map[string]int{}
			}
			key, _ := json.Marshal(inst)
			v, ok := variants[inst.Symbol][string(key)]
			if !ok {
				v = len(s.variants)
				s.variants = append(s.variants, inst)
				variants[inst.Symbol][string(key)] = v
			}
			s.days = append(s.days, poolDay{n, v})
		}
	}
	screened := map[string]bool{}
	rows, err := w.S.DB.Query(ctx, `SELECT symbol FROM backtest_screen_stocks WHERE run_id=$1`, rid)
	if err != nil {
		return false, err
	}
	for rows.Next() {
		var symbol string
		rows.Scan(&symbol)
		screened[symbol] = true
	}
	rows.Close()
	remaining := []string{}
	for symbol := range stocks {
		if !screened[symbol] {
			remaining = append(remaining, symbol)
		}
	}
	sort.Strings(remaining)
	var finished atomic.Int64
	finished.Store(int64(len(stocks) - len(remaining)))
	definition := sd.Research()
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
	queue := make(chan string)
	go func() {
		defer close(queue)
		for _, symbol := range remaining {
			select {
			case queue <- symbol:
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
			for symbol := range queue {
				s := stocks[symbol]
				loader := NewScreenLoader(w.S, symbol, dates[s.days[len(s.days)-1].date])
				matched, unknown := []string{}, []string{}
				for _, day := range s.days {
					date, inst := dates[day.date], s.variants[day.variant]
					input := Input{Engine: version, Instrument: inst, Daily: []Bar{}, Sources: []map[string]any{}}
					if inst.Market != "unknown" {
						var err error
						if len(s.days) > 1 {
							input, err = loader.Load(work, definition, inst, date, version)
						} else {
							input, err = LoadScreenVersion(work, w.S, definition, inst, date, version)
						}
						if err != nil {
							fail(err)
							return
						}
					}
					switch ScreenEvaluate(sd, input, date)["status"] {
					case "matched":
						matched = append(matched, date)
					case "unknown":
						unknown = append(unknown, date)
					}
				}
				if _, err := w.S.DB.Exec(work, `INSERT INTO backtest_screen_stocks(run_id,symbol,matched,unknown) VALUES($1,$2,$3::text[]::date[],$4::text[]::date[]) ON CONFLICT DO NOTHING`, rid, symbol, matched, unknown); err != nil {
					fail(err)
					return
				}
				finished.Add(1)
			}
		}()
	}
	waited := make(chan struct{})
	go func() { wg.Wait(); close(waited) }()
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	running := true
	report := func() {
		n := finished.Load()
		w.S.DB.Exec(ctx, `UPDATE jobs SET done=$2,total=$3,message=$4,updated_at=now() WHERE id=$1`, jid, n, len(stocks), fmt.Sprintf("選股中 %d/%d 檔（%d 個交易日）", n, len(stocks), len(dates)))
	}
	for open := true; open; {
		select {
		case <-waited:
			open = false
		case <-tick.C:
			report()
			if !w.active(ctx, jid) {
				running = false
				stop()
			}
		}
	}
	mu.Lock()
	failure := failed
	mu.Unlock()
	if failure != nil {
		return false, failure
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if !running {
		return false, nil
	}
	report()
	days, _ := json.Marshal(scope)
	if _, err = w.S.DB.Exec(ctx, `INSERT INTO backtest_pools(run_id,days,completed_at) VALUES($1,$2,now())
		ON CONFLICT(run_id) DO UPDATE SET days=excluded.days,completed_at=excluded.completed_at`, rid, days); err != nil {
		return false, err
	}
	return true, nil
}

// poolDays are the days the template selected each stock ever selected.
func (w Worker) poolDays(ctx context.Context, rid int64) (map[string]map[string]bool, error) {
	rows, err := w.S.DB.Query(ctx, `SELECT symbol,matched::text[] FROM backtest_screen_stocks WHERE run_id=$1 AND cardinality(matched)>0`, rid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]map[string]bool{}
	for rows.Next() {
		var symbol string
		var days []string
		if err = rows.Scan(&symbol, &days); err != nil {
			return nil, err
		}
		out[symbol] = map[string]bool{}
		for _, day := range days {
			out[symbol][day] = true
		}
	}
	return out, rows.Err()
}

// poolCandidates are the stocks the template ever selected.
func (w Worker) poolCandidates(ctx context.Context, rid int64) ([]string, error) {
	rows, err := w.S.DB.Query(ctx, `SELECT symbol FROM backtest_screen_stocks WHERE run_id=$1 AND cardinality(matched)>0 ORDER BY symbol`, rid)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// captureAll captures a screened pool's stocks eight at a time, each with
// its own transaction; done is false when the job stopped running first.
func (w Worker) captureAll(ctx context.Context, jid, rid int64, d Definition, m *manifest, start, end, version string, pools map[string]map[string]bool) (bool, error) {
	if m.Captured >= len(m.Instruments) {
		return true, nil
	}
	captured := map[string]bool{}
	rows, err := w.S.DB.Query(ctx, `SELECT symbol FROM backtest_inputs WHERE run_id=$1`, rid)
	if err != nil {
		return false, err
	}
	for rows.Next() {
		var symbol string
		rows.Scan(&symbol)
		captured[symbol] = true
	}
	rows.Close()
	remaining := []Instrument{}
	for _, inst := range m.Instruments {
		if !captured[inst.Symbol] {
			remaining = append(remaining, inst)
		}
	}
	var finished atomic.Int64
	finished.Store(int64(len(m.Instruments) - len(remaining)))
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
	queue := make(chan Instrument)
	go func() {
		defer close(queue)
		for _, inst := range remaining {
			select {
			case queue <- inst:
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
			for inst := range queue {
				pool := pools[inst.Symbol]
				if pool == nil {
					pool = map[string]bool{}
				}
				data, meta, err := snapshotRows(work, w.S, rid, d, inst, start, end, version, pool)
				if err != nil {
					fail(err)
					return
				}
				err = pgx.BeginFunc(work, w.S.DB, func(tx pgx.Tx) error {
					if _, err := tx.CopyFrom(work, pgx.Identifier{"backtest_bars"}, []string{"run_id", "symbol", "kind", "date", "key", "payload"}, pgx.CopyFromRows(data)); err != nil {
						return err
					}
					_, err := tx.Exec(work, `INSERT INTO backtest_inputs(run_id,symbol,payload) VALUES($1,$2,$3)`, rid, inst.Symbol, meta)
					return err
				})
				if err != nil {
					fail(err)
					return
				}
				finished.Add(1)
			}
		}()
	}
	waited := make(chan struct{})
	go func() { wg.Wait(); close(waited) }()
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	running := true
	report := func() {
		n := finished.Load()
		w.S.DB.Exec(ctx, `UPDATE jobs SET total=$2,done=$3,message=$4,updated_at=now() WHERE id=$1`, jid, len(m.Instruments), n, fmt.Sprintf("保存入選股票的輸入快照 %d/%d", n, len(m.Instruments)))
	}
	for open := true; open; {
		select {
		case <-waited:
			open = false
		case <-tick.C:
			report()
			if !w.active(ctx, jid) {
				running = false
				stop()
			}
		}
	}
	mu.Lock()
	failure := failed
	mu.Unlock()
	if failure != nil {
		return false, failure
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if !running {
		return false, nil
	}
	report()
	m.Captured = len(m.Instruments)
	mb, _ := json.Marshal(m)
	_, err = w.S.DB.Exec(ctx, `UPDATE backtests SET snapshot=$2 WHERE id=$1`, rid, mb)
	return err == nil, err
}

// slimPool drops, once a screened pool's backtest is done, the snapshot rows
// no step read: the days a stock never bought was not selected.
func (w Worker) slimPool(ctx context.Context, rid int64) error {
	_, err := w.S.DB.Exec(ctx, `DELETE FROM backtest_bars b USING backtest_screen_stocks s
		WHERE b.run_id=$1 AND s.run_id=$1 AND s.symbol=b.symbol AND NOT (b.date = ANY(s.matched))
		AND NOT EXISTS (SELECT 1 FROM backtest_steps t, jsonb_array_elements(t.trades) x WHERE t.run_id=$1 AND x->>'symbol'=b.symbol)`, rid)
	return err
}
