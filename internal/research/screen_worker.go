package research

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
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
	for ctx.Err() == nil {
		var jid, rid int64
		e = w.S.DB.QueryRow(ctx, `UPDATE jobs SET state='running',updated_at=now() WHERE id=(SELECT id FROM jobs WHERE kind='screening' AND state IN ('queued','waiting') AND next_run<=now() ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,(params->>'run_id')::bigint`).Scan(&jid, &rid)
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
			return nil
		case <-time.After(time.Second):
		}
	}
	return nil
}
func (w ScreenWorker) Step(ctx context.Context, jid, rid int64) error {
	var d ScreenDefinition
	var version string
	var owner int64
	if err := w.S.DB.QueryRow(ctx, `SELECT definition,engine_version,user_id FROM screening_runs WHERE id=$1 AND job_id=$2 AND completed_at IS NULL`, rid, jid).Scan(&d, &version, &owner); err != nil {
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
	definition := d.Research()
	for _, date := range dates {
		rows, err := w.S.DB.Query(ctx, `SELECT stock FROM screening_run_days d, jsonb_array_elements(d.universe) WITH ORDINALITY AS u(stock,ord)
			WHERE d.run_id=$1 AND d.date=$2 AND NOT EXISTS (
				SELECT 1 FROM screening_results r WHERE (r.run_id,r.date)=(d.run_id,d.date) AND r.symbol=stock->>'symbol'
			) ORDER BY ord`, rid, date)
		if err != nil {
			return err
		}
		stocks, err := pgx.CollectRows(rows, pgx.RowTo[Instrument])
		if err != nil {
			return err
		}
		for _, inst := range stocks {
			var result map[string]any
			if d.Pine != nil {
				status := "unknown"
				result = map[string]any{"symbol": inst.Symbol, "name": inst.Name, "market": inst.Market, "error": "查無此股票"}
				if inst.Market != "unknown" {
					if status, result, err = w.Pine.Screen(ctx, owner, *d.Pine, inst, date); err != nil {
						return err
					}
				}
				result["status"], result["sort_value"] = status, nil
			} else {
				input := Input{Engine: version, Instrument: inst, Daily: []Bar{}, Sources: []map[string]any{}}
				if inst.Market != "unknown" {
					input, err = LoadScreenVersion(ctx, w.S, definition, inst, date, version)
					if err != nil {
						return err
					}
				}
				result = ScreenEvaluate(d, input, date)
			}
			tag, err := w.S.DB.Exec(ctx, `WITH active AS (
				SELECT id FROM jobs WHERE id=$1 AND state='running' FOR UPDATE
			), saved AS (
				INSERT INTO screening_results(run_id,date,symbol,status,sort_value,payload)
				SELECT $2,$3::date,$4,$5,$6,$7 FROM active ON CONFLICT DO NOTHING RETURNING 1
			) UPDATE jobs SET done=done+(SELECT count(*) FROM saved),
				checkpoint=jsonb_build_object('date',$3::date,'last_symbol',$4::text),
				message='依本機正式資料逐日選股',updated_at=now() FROM active WHERE jobs.id=active.id`,
				jid, rid, date, inst.Symbol, result["status"], result["sort_value"], result)
			if err != nil || tag.RowsAffected() == 0 {
				return err
			}
		}
		tag, err := w.S.DB.Exec(ctx, `UPDATE screening_run_days SET completed_at=now() WHERE run_id=$1 AND date=$2
			AND EXISTS(SELECT 1 FROM jobs WHERE id=$3 AND state='running' FOR UPDATE)`, rid, date, jid)
		if err != nil || tag.RowsAffected() == 0 {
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
	return tx.Commit(ctx)
}
