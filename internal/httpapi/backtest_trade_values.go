package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"net/url"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/xuri/excelize/v2"

	"twstock/internal/realtime"
	"twstock/internal/research"
	"twstock/internal/screenexport"
)

// 回測結果's round trips with the columns a member turns on (user, 2026-12-31:
// 「回測結果 顯示進場出場的列表 可以做想市場篩選欄位設定那樣」): 布林位階, 月線斜率
// and other fields of 快速選股 on the days a trade was decided on. The values
// are worked out when a page first asks for a backtest's, and kept.

// readRun is a backtest somebody may read.
type readRun struct {
	id      int64
	name    string
	version int
	// mark tells the backtest as it is from one continued since.
	mark string
	// unfinished: its trades may still change.
	unfinished bool
}

// readableRun is the backtest of the path, or the answer that there is none
// the member may read: the same members read it as its report.
func (s *Server) readableRun(w http.ResponseWriter, r *http.Request) (readRun, bool) {
	run := readRun{id: pathID(r)}
	err := s.S.DB.QueryRow(r.Context(), `SELECT s.name,v.version,coalesce(b.completed_at::text,'')||'/'||j.done,j.state IN ('queued','running','waiting','paused')
		FROM backtests b JOIN jobs j ON j.id=b.job_id JOIN strategy_versions v ON v.id=b.version_id JOIN strategies s ON s.id=v.strategy_id
		WHERE b.id=$1 AND `+backtestReadable, run.id, user(r).ID, user(r).admin()).Scan(&run.name, &run.version, &run.mark, &run.unfinished)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, "找不到回測")
		return run, false
	}
	if err != nil {
		s.dbError(w, err)
		return run, false
	}
	return run, true
}

// tradeValueJobs are the backtests whose values are being worked out: one at
// a time, the others in turn.
type tradeValueJobs struct {
	mu   sync.Mutex
	jobs map[int64]*tradeValueJob
	turn sync.Mutex
}

type tradeValueJob struct {
	done, total int
	err         error
}

// tradeValueWorkers is how many stocks are worked out at once: fewer while
// the market is open, when the site has its quotes to follow.
func tradeValueWorkers(now time.Time) int {
	if day := now.In(realtime.Taipei).Weekday(); day != time.Saturday && day != time.Sunday && realtime.InSession(now, "twse") {
		return 2
	}
	return 4
}

// storedTradeValues are the values kept of the backtest as it is; nil when
// there are none. again: some have been missing for a day, and what came late
// may be there now.
func (s *Server) storedTradeValues(ctx context.Context, run readRun) (raw []byte, again bool, err error) {
	err = s.S.DB.QueryRow(ctx, `SELECT result,blank AND computed_at<now()-interval '1 day' FROM backtest_trade_values WHERE run_id=$1 AND version=$2 AND run_mark=$3`,
		run.id, research.TradeValuesVersion, run.mark).Scan(&raw, &again)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	return raw, again, err
}

// startTradeValues has the backtest's values worked out, unless they are
// being: how far that is.
func (s *Server) startTradeValues(run readRun) (done, total int) {
	t := &s.tradeValues
	t.mu.Lock()
	defer t.mu.Unlock()
	if job := t.jobs[run.id]; job != nil && job.err == nil {
		return job.done, job.total
	}
	if t.jobs == nil {
		t.jobs = map[int64]*tradeValueJob{}
	}
	job := &tradeValueJob{}
	t.jobs[run.id] = job
	go func() {
		t.turn.Lock()
		defer t.turn.Unlock()
		ctx, stop := context.WithTimeout(context.Background(), 15*time.Minute)
		defer stop()
		err := s.computeTradeValues(ctx, run, func(done, total int) {
			t.mu.Lock()
			job.done, job.total = done, total
			t.mu.Unlock()
		})
		t.mu.Lock()
		defer t.mu.Unlock()
		if err == nil {
			delete(t.jobs, run.id)
			return
		}
		// The next look is told, and the one after it starts over.
		job.err = err
		log.Printf("trade values of backtest %d: %v", run.id, err)
	}()
	return 0, 0
}

// failedTradeValues tells once that working the values out failed.
func (s *Server) failedTradeValues(run readRun) bool {
	t := &s.tradeValues
	t.mu.Lock()
	defer t.mu.Unlock()
	if job := t.jobs[run.id]; job == nil || job.err == nil {
		return false
	}
	delete(t.jobs, run.id)
	return true
}

func (s *Server) computeTradeValues(ctx context.Context, run readRun, progress func(done, total int)) error {
	analysis, err := research.AnalyzeBacktest(ctx, s.S, run.id)
	if err != nil {
		return err
	}
	values, err := research.TradeValuesOf(ctx, s.S, analysis, tradeValueWorkers(time.Now()), progress)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(values)
	if err != nil {
		return err
	}
	// A backtest deleted meanwhile keeps none.
	_, err = s.S.DB.Exec(ctx, `INSERT INTO backtest_trade_values(run_id,version,run_mark,blank,result) SELECT id,$2,$3,$4,$5 FROM backtests WHERE id=$1
		ON CONFLICT(run_id) DO UPDATE SET version=excluded.version,run_mark=excluded.run_mark,blank=excluded.blank,result=excluded.result,computed_at=now()`,
		run.id, research.TradeValuesVersion, run.mark, values.Blank, raw)
	return err
}

// backtestTradeValues answers with the values (ready), how far working them
// out is (working), that the backtest has yet to end (running), or why they
// could not be worked out (failed): the next look tries again.
func (s *Server) backtestTradeValues(w http.ResponseWriter, r *http.Request) {
	run, ok := s.readableRun(w, r)
	if !ok {
		return
	}
	if run.unfinished {
		write(w, 200, map[string]any{"state": "running"})
		return
	}
	raw, again, err := s.storedTradeValues(r.Context(), run)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if raw != nil {
		if again {
			s.startTradeValues(run)
		}
		write(w, 200, map[string]any{"state": "ready", "values": json.RawMessage(raw)})
		return
	}
	if s.failedTradeValues(run) {
		write(w, 200, map[string]any{"state": "failed", "error": "欄位數值沒有算成，請再試一次"})
		return
	}
	done, total := s.startTradeValues(run)
	write(w, 200, map[string]any{"state": "working", "done": done, "total": total})
}

// tradeValueText is a value's heading in the file and its unit: 億 divides
// money, 小數比例 is written as a percentage.
var tradeValueText = map[string]struct {
	label string
	over  float64
}{
	"boll_position": {"布林位階", 1}, "ma20_slope": {"月線斜率", 1}, "bandwidth_lower": {"布林帶寬（下軌）", 1}, "bandwidth": {"布林帶寬（國際）", 1},
	"k": {"K 值", 1}, "d": {"D 值", 1}, "rsi": {"RSI（14 日）", 1}, "osc": {"MACD 柱狀差值", 1}, "bias": {"20 日乖離率", 1},
	"change_rate": {"當日漲跌幅", 1}, "volume_ratio": {"量比（對前 20 日均量）", 1},
	"foreign_capital5": {"外資 5 日／股本", 1}, "trust_capital5": {"投信 5 日／股本", 1}, "broker_capital5": {"主力 5 日／股本", 1},
	"foreign_trust_capital5": {"外投 5 日／股本", 1}, "trust_days": {"投信連續買賣超天數", 1},
	"revenue_yoy": {"月營收年增率", 1}, "per": {"本益比", 1}, "market_value": {"市值（億元）", 1e8}, "amount": {"成交金額（億元）", 1e8},
	"large_holder_change400": {"400 張大戶週增減（百分點）", 1}, "large_holder_change1000": {"1000 張大戶週增減（百分點）", 1}, "margin_change": {"融資增減（張）", 1},
}

// tripColumns are the file's columns for each of the page's own.
var tripColumns = map[string][]screenexport.Column{
	"entry":     {{Key: "entry", Label: "進場日"}, {Key: "signal", Label: "進場訊號日"}},
	"exit":      {{Key: "exit", Label: "出場日"}, {Key: "exit_signal", Label: "出場訊號日"}},
	"held_days": {{Key: "held_days", Label: "持有天數"}, {Key: "extended", Label: "續抱"}},
	"prices":    {{Key: "entry_price", Label: "進場價"}, {Key: "exit_price", Label: "出場價"}, {Key: "adds", Label: "加碼次數"}},
	"shares":    {{Key: "lots", Label: "張數"}},
	"return":    {{Key: "return", Label: "報酬率", Unit: "小數比例"}},
	"profit":    {{Key: "profit", Label: "損益"}, {Key: "fees", Label: "費稅"}},
	"reason":    {{Key: "reason", Label: "出場原因"}},
	"set":       {{Key: "set", Label: "套別"}},
}

// backtestTripsExport writes the round trips as the page shows them: its
// columns in its order, and the trips it lists (their places in the
// analysis's round_trips) in the order it lists them. The positions still
// open are the second sheet. A value has a column for the entry and one for
// the exit (the last day, of a position still open).
func (s *Server) backtestTripsExport(w http.ResponseWriter, r *http.Request) {
	run, ok := s.readableRun(w, r)
	if !ok {
		return
	}
	var body struct {
		Columns []string `json:"columns"`
		Trips   []int    `json:"trips"`
	}
	if !decode(w, r, &body) {
		return
	}
	stock := []screenexport.Column{{Key: "symbol", Label: "代號"}, {Key: "name", Label: "名稱"}}
	columns := slices.Clone(stock)
	held := append(slices.Clone(stock), screenexport.Column{Key: "entry", Label: "進場日"}, screenexport.Column{Key: "signal", Label: "進場訊號日"},
		screenexport.Column{Key: "days", Label: "持有天數"}, screenexport.Column{Key: "entry_price", Label: "成本價"}, screenexport.Column{Key: "last_price", Label: "最後價格"},
		screenexport.Column{Key: "lots", Label: "張數"}, screenexport.Column{Key: "return", Label: "未實現報酬", Unit: "小數比例"}, screenexport.Column{Key: "profit", Label: "未實現損益"})
	fields, seen := []string{}, map[string]bool{}
	for _, key := range body.Columns {
		text, isValue := tradeValueText[key]
		own := tripColumns[key]
		if seen[key] || !isValue && own == nil {
			fail(w, 400, "匯出的欄位不正確，請重新整理後再試")
			return
		}
		seen[key] = true
		if !isValue {
			columns = append(columns, own...)
			continue
		}
		fields = append(fields, key)
		field, _ := research.FieldByID(key)
		unit := ""
		if field.Unit == "小數比例" {
			unit = field.Unit
		}
		columns = append(columns, screenexport.Column{Key: key + "|in", Label: text.label + "・進場", Unit: unit}, screenexport.Column{Key: key + "|out", Label: text.label + "・出場", Unit: unit})
		held = append(held, screenexport.Column{Key: key + "|in", Label: text.label + "・進場", Unit: unit}, screenexport.Column{Key: key + "|out", Label: text.label + "・最後一天", Unit: unit})
	}
	var values research.TradeValues
	if len(fields) > 0 {
		raw, _, err := s.storedTradeValues(r.Context(), run)
		if err != nil {
			s.dbError(w, err)
			return
		}
		if raw == nil {
			message := "欄位數值還在計算，算完再匯出"
			if run.unfinished {
				message = "這些欄位要等回測跑完才有數值，請先隱藏再匯出"
			}
			fail(w, 409, message)
			return
		}
		if err = json.Unmarshal(raw, &values); err != nil {
			s.dbError(w, err)
			return
		}
	}
	analysis, err := research.AnalyzeBacktest(r.Context(), s.S, run.id)
	if err != nil {
		s.dbError(w, err)
		return
	}
	put := func(row map[string]any, side, symbol, signal string) {
		have := values.Values[research.TradeValueKey(symbol, signal)]
		for _, key := range fields {
			if k := slices.Index(values.Fields, key); k >= 0 && k < len(have) && have[k] != nil {
				row[key+side] = *have[k] / tradeValueText[key].over
				if field, _ := research.FieldByID(key); field.Unit != "小數比例" {
					row[key+side] = math.Round(*have[k]/tradeValueText[key].over*1e4) / 1e4
				}
			}
		}
	}
	trips, listed := []map[string]any{}, map[int]bool{}
	for _, i := range body.Trips {
		if i < 0 || i >= len(analysis.RoundTrips) || listed[i] {
			fail(w, 400, "匯出的交易不正確，請重新整理後再試")
			return
		}
		listed[i] = true
		t := analysis.RoundTrips[i]
		row := map[string]any{"symbol": t.Symbol, "name": t.Name, "entry": t.Entry, "signal": t.Signal, "exit": t.Exit, "exit_signal": t.ExitSignal,
			"held_days": t.HeldDays, "extended": "", "entry_price": math.Round(t.EntryPrice*1e4) / 1e4, "exit_price": t.ExitPrice, "adds": t.Adds, "lots": t.Shares / 1000,
			"return": t.Return, "profit": math.Round(t.Profit), "fees": math.Round(t.Fees), "reason": t.Reason, "set": t.SetName}
		if t.Extended {
			row["extended"] = "是"
		}
		put(row, "|in", t.Symbol, t.Signal)
		put(row, "|out", t.Symbol, t.ExitSignal)
		trips = append(trips, row)
	}
	open := []map[string]any{}
	for _, p := range analysis.Open {
		row := map[string]any{"symbol": p.Symbol, "name": p.Name, "entry": p.Entry, "signal": p.Signal, "days": p.Days, "entry_price": math.Round(p.EntryPrice*1e4) / 1e4,
			"last_price": p.LastPrice, "lots": p.Shares / 1000, "return": p.Return, "profit": math.Round(p.Profit)}
		put(row, "|in", p.Symbol, p.Signal)
		put(row, "|out", p.Symbol, values.Last)
		open = append(open, row)
	}
	rows := func(items []map[string]any) screenexport.Rows {
		return func(yield func(map[string]any, error) bool) {
			for _, item := range items {
				if !yield(item, nil) {
					return
				}
			}
		}
	}
	var out bytes.Buffer
	err = screenexport.WriteSheetsXLSX(&out, columns, screenexport.Sheet{Name: "每趟交易", Rows: rows(trips)}, screenexport.Sheet{Name: "期末持倉", Rows: rows(open), Columns: held})
	if errors.Is(err, excelize.ErrMaxRows) {
		fail(w, 422, "資料超過單張 Excel 工作表容量，請先篩選再匯出")
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="backtest-%d-trips.xlsx"; filename*=UTF-8''%s`, run.id,
		url.PathEscape(fmt.Sprintf("暮盤_%s_v%d_每趟交易_%d.xlsx", run.name, run.version, run.id))))
	w.Write(out.Bytes())
}
