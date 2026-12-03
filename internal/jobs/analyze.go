package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

func (w *Worker) Analyze(ctx context.Context, symbol, profile string, ruleID int64, start, end string) error {
	tx, e := w.S.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	var rev int64
	if e = tx.QueryRow(ctx, "SELECT last_value FROM data_revision_seq").Scan(&rev); e != nil {
		return e
	}
	var params []byte
	var kind, listed string
	if e := tx.QueryRow(ctx, "SELECT kind,coalesce(listed_on::text,'') FROM instruments WHERE symbol=$1", symbol).Scan(&kind, &listed); e != nil {
		return e
	}
	if ruleID == 0 {
		if e := tx.QueryRow(ctx, "SELECT id,params FROM rules ORDER BY id DESC LIMIT 1").Scan(&ruleID, &params); e != nil {
			return e
		}
	} else {
		if e := tx.QueryRow(ctx, "SELECT params FROM rules WHERE id=$1", ruleID).Scan(&params); e != nil {
			return e
		}
	}
	var rules analysis.Rules
	if e := json.Unmarshal(params, &rules); e != nil {
		return e
	}
	var min, max string
	table := "prices"
	if profile == "excel" {
		table = "imported_metrics"
	}
	if e := tx.QueryRow(ctx, fmt.Sprintf("SELECT COALESCE(min(date)::text,''),COALESCE(max(date)::text,'') FROM %s WHERE symbol=$1", table), symbol).Scan(&min, &max); e != nil {
		return e
	}
	if min == "" {
		return nil
	}
	var dates []string
	rows, e := tx.Query(ctx, `SELECT DISTINCT date::text FROM calendar WHERE is_open AND date>=$1 AND date<=$2
 UNION SELECT date::text FROM prices WHERE symbol=$3 AND date>=$1 AND date<=$2
 UNION SELECT date::text FROM imported_metrics WHERE symbol=$3 AND date>=$1 AND date<=$2 ORDER BY 1`, min, max, symbol)
	if e != nil {
		return e
	}
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			rows.Close()
			return err
		}
		dates = append(dates, d)
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	days := make([]analysis.Day, len(dates))
	index := map[string]int{}
	for i, d := range dates {
		days[i].Date = d
		index[d] = i
	}
	sources := []string{}
	noTradeDates := map[string]bool{}
	if profile == "finmind" {
		rows, e = tx.Query(ctx, `SELECT p.date::text,p.volume::float8,(i.trust_buy-i.trust_sell)::float8,
   (b.top_buy-b.top_sell)::float8,s.issued::float8,p.source,COALESCE(b.confirmed_no_trades,false)
   FROM prices p LEFT JOIN institutional i USING(symbol,date) LEFT JOIN effective_broker_daily b USING(symbol,date)
   LEFT JOIN LATERAL(SELECT issued FROM shares WHERE symbol=p.symbol AND date<=p.date ORDER BY date DESC LIMIT 1) s ON true
   WHERE p.symbol=$1 ORDER BY p.date`, symbol)
		if e != nil {
			return e
		}
		seen := map[string]bool{}
		for rows.Next() {
			var d, source string
			var vol, trust, broker, shares *float64
			var noTrades bool
			if e = rows.Scan(&d, &vol, &trust, &broker, &shares, &source, &noTrades); e != nil {
				rows.Close()
				return e
			}
			if noTrades {
				noTradeDates[d] = true
			}
			if i, ok := index[d]; ok {
				days[i].Volume = vol
				days[i].TrustNet = trust
				days[i].BrokerNet = broker
				days[i].Shares = shares
			}
			if !seen[source] {
				sources = append(sources, source)
				seen[source] = true
			}
		}
		rows.Close()
		if e = rows.Err(); e != nil {
			return e
		}
		days = analysis.Derive(days)
		if rules.DirectionBasis == analysis.BrokerIntervalLotVersion && kind == "stock" {
			from, to := min, max
			if start > from {
				from = start
			}
			if end != "" && end < to {
				to = end
			}
			if from <= to {
				if err := loadDirectionLots(ctx, tx, symbol, listed, from, to, days, index); err != nil {
					return err
				}
			}
		}
	} else {
		// Imported workbooks contain the original percentage inputs.
		rules.DirectionBasis = ""
		rows, e = tx.Query(ctx, "SELECT date::text,values,source FROM imported_metrics WHERE symbol=$1 AND profile='excel' ORDER BY date", symbol)
		if e != nil {
			return e
		}
		seen := map[string]bool{}
		for rows.Next() {
			var date, source string
			var data []byte
			if e = rows.Scan(&date, &data, &source); e != nil {
				rows.Close()
				return e
			}
			if i, ok := index[date]; ok {
				if e = json.Unmarshal(data, &days[i].Metrics); e != nil {
					rows.Close()
					return e
				}
			}
			if !seen[source] {
				sources = append(sources, source)
				seen[source] = true
			}
		}
		rows.Close()
		if e = rows.Err(); e != nil {
			return e
		}
		days = analysis.ImportedTrend(days)
	}
	batch := &pgx.Batch{}
	for i, day := range days {
		if start != "" && day.Date < start {
			continue
		}
		if end != "" && day.Date > end {
			continue
		}
		r := analysis.Evaluate(days, i, rules, kind)
		r.Evidence["algorithm"] = profile
		if profile == "finmind" {
			r.Evidence["algorithm_version"] = "finmind-15-v3-official-no-trades"
			confirmed := []string{}
			first := i - 19
			if first < 0 {
				first = 0
			}
			for k := first; k <= i; k++ {
				if noTradeDates[days[k].Date] {
					confirmed = append(confirmed, days[k].Date)
				}
			}
			r.Evidence["confirmed_no_trade_dates"] = confirmed
			r.Evidence["no_trade_policy"] = "原始行情的成交股數、金額與筆數皆為零時，主力淨買超推導為零；未回傳行情仍保留缺漏。"
		}
		r.Evidence["sources"] = sources
		r.Evidence["thresholds"] = rules
		r.Evidence["price_basis"] = "unadjusted"
		r.Evidence["historical_basis"] = "依現有修訂資料與所選規則重建，非當時發布快照"
		metrics, missing, evidence := marshal(r.Metrics), marshal(r.Missing), marshal(r.Evidence)
		batch.Queue(`INSERT INTO signals(symbol,date,profile,rule_id,revision,list_signal,direction,status,missing,metrics,evidence)
   SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
   WHERE NOT EXISTS(SELECT 1 FROM (SELECT revision,list_signal,direction,status,missing,metrics,evidence FROM signals WHERE symbol=$1 AND date=$2 AND profile=$3 AND rule_id=$4 ORDER BY revision DESC LIMIT 1) latest
    WHERE revision>$5 OR (list_signal=$6 AND direction=$7 AND status=$8 AND missing=$9::jsonb AND metrics=$10::jsonb AND evidence=$11::jsonb))
   ON CONFLICT(symbol,date,profile,rule_id,revision) DO UPDATE SET list_signal=excluded.list_signal,direction=excluded.direction,status=excluded.status,missing=excluded.missing,metrics=excluded.metrics,evidence=excluded.evidence,created_at=now()`,
			symbol, day.Date, profile, ruleID, rev, r.ListSignal, r.Direction, r.Status, missing, metrics, evidence)
	}
	result := tx.SendBatch(ctx, batch)
	if e = result.Close(); e != nil {
		return e
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	if w.Redis != nil {
		w.Redis.Incr(ctx, "query_generation")
	}
	return nil
}
func (w *Worker) recalculateStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" {
			j.Params.Start = "1900-01-01"
		}
		if j.Params.End == "" {
			j.Params.End = "2999-12-31"
		}
		if j.Params.RuleID == 0 {
			w.S.DB.QueryRow(ctx, "SELECT max(id) FROM rules").Scan(&j.Params.RuleID)
		}
		symbols := j.Params.Symbols
		if len(symbols) == 0 {
			rows, e := w.S.DB.Query(ctx, "SELECT symbol FROM instruments WHERE kind IN ('stock','etf') ORDER BY symbol")
			if e != nil {
				return e
			}
			for rows.Next() {
				var s string
				rows.Scan(&s)
				symbols = append(symbols, s)
			}
			rows.Close()
			if e = rows.Err(); e != nil {
				return e
			}
		}
		tx, e := w.S.DB.Begin(ctx)
		if e != nil {
			return e
		}
		defer tx.Rollback(ctx)
		for _, s := range symbols {
			_, e = tx.Exec(ctx, "INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,'analysis',$3,$4) ON CONFLICT DO NOTHING", j.ID, s, j.Params.Start, j.Params.End)
			if e != nil {
				return e
			}
		}
		_, e = tx.Exec(ctx, "UPDATE jobs SET state='queued',params=$2,checkpoint='{\"prepared\":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1) WHERE id=$1 AND state='running'", j.ID, marshal(j.Params))
		if e != nil {
			return e
		}
		return tx.Commit(ctx)
	}
	it, e := w.claimItem(ctx, j)
	if e == pgx.ErrNoRows {
		return w.settleItems(ctx, j)
	}
	if e != nil {
		return e
	}
	for _, profile := range []string{"finmind", "excel"} {
		if j.Params.Profile != "" && j.Params.Profile != profile {
			continue
		}
		if e = w.Analyze(ctx, it.Symbol, profile, j.Params.RuleID, it.Start, it.End); e != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			log.Printf("analysis job %d symbol %s: %v", j.ID, it.Symbol, e)
			if _, err := w.S.DB.Exec(ctx, `WITH changed AS (
 UPDATE job_items SET state='pending',retry_kind='calculation',message='計算暫時失敗，稍後重試此標的',next_run=now()+$3*interval '1 second',
 execution_id=NULL,lease_until=NULL WHERE id=$1 AND execution_id=$2 AND state='running' RETURNING *)
 INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count) SELECT job_id,id,attempts,state,message,row_count FROM changed`, it.ID, it.Token, store.MissingDataRetry(it.Attempts).Seconds()); err != nil {
				return err
			}
			return w.settleItems(ctx, j)
		}
	}
	e = pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		changed, err := tx.Exec(ctx, `WITH saved AS (
 UPDATE job_items SET state='fetched',finished_at=now(),message='重算完成',retry_kind='',execution_id=NULL,lease_until=NULL
 WHERE id=$1 AND state='running' AND execution_id=$2 RETURNING job_id)
 UPDATE jobs j SET done=done+1,updated_at=now() FROM saved WHERE j.id=saved.job_id`, it.ID, it.Token)
		if err != nil || changed.RowsAffected() == 0 {
			return err
		}
		if j.Params.Purpose == "calculation-repair" {
			var day string
			if err := tx.QueryRow(ctx, "SELECT coalesce(max(date)::text,'') FROM prices").Scan(&day); err != nil {
				return err
			}
			if day >= it.Start && day <= it.End {
				return queueGroupQuality(ctx, tx, day, []string{it.Symbol})
			}
			return nil
		}
		if j.Grouped && it.End >= j.Params.End {
			return queueGroupQuality(ctx, tx, j.Params.End, []string{it.Symbol})
		}
		return nil
	})
	if e != nil {
		return e
	}
	return w.settleItems(ctx, j)
}
