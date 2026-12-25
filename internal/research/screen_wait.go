package research

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// A 快速選股 with 腳本文字 conditions: the stocks its other conditions decide
// are done at once, as in any screening; the others wait in screening_texts
// for the script worker (internal/pinenotify), which has the engines. The job
// is put back between two looks, so a script that takes an hour on the whole
// market holds none of the places other members' screenings run in.

// stockChoice picks stocks of a run beyond those without a result.
type stockChoice string

const (
	everyStock stockChoice = ""
	// freshStocks have not been judged by the other conditions yet.
	freshStocks stockChoice = ` AND NOT EXISTS (SELECT 1 FROM screening_texts t WHERE (t.run_id,t.date)=(d.run_id,d.date) AND t.symbol=stock->>'symbol')`
	// calculatedStocks have everything they waited for.
	calculatedStocks stockChoice = ` AND EXISTS (SELECT 1 FROM screening_texts t WHERE (t.run_id,t.date)=(d.run_id,d.date) AND t.symbol=stock->>'symbol')
		AND NOT EXISTS (SELECT 1 FROM screening_texts t WHERE (t.run_id,t.date)=(d.run_id,d.date) AND t.symbol=stock->>'symbol' AND t.state<>'done')`
)

// textsPause is how long a screening leaves its scripts before it looks again.
const textsPause = "3 seconds"

// stepTexts takes such a run as far as it goes now. finished is false where
// the job has stopped or was put back to wait.
func (w ScreenWorker) stepTexts(ctx context.Context, jid, rid int64, d ScreenDefinition, version string, dates []string) (finished bool, err error) {
	for _, which := range []stockChoice{freshStocks, calculatedStocks} {
		if running, err := w.screenStocks(ctx, jid, rid, d, version, nil, which); err != nil || !running {
			return false, err
		}
	}
	// What is still wanted, said again: the script worker leaves out what
	// nobody has asked for lately.
	tag, err := w.S.DB.Exec(ctx, `UPDATE screening_texts SET wanted_at=now() WHERE run_id=$1 AND state<>'done'`, rid)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 0 {
		// Those done since the look above are judged in the next round.
		var left bool
		if err = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM screening_run_days d, jsonb_array_elements(d.universe) u(stock)
			WHERE d.run_id=$1 AND d.completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM screening_results r WHERE (r.run_id,r.date)=(d.run_id,d.date) AND r.symbol=stock->>'symbol'))`, rid).Scan(&left); err != nil {
			return false, err
		}
		if !left {
			return w.completeDays(ctx, jid, rid, dates)
		}
	}
	var stocks int
	var alive bool
	if err = w.S.DB.QueryRow(ctx, `SELECT (SELECT count(DISTINCT (date,symbol)) FROM screening_texts WHERE run_id=$1 AND state<>'done'),
		EXISTS(SELECT 1 FROM settings WHERE key='pine-notify-worker' AND updated_at>now()-interval '2 minutes')`, rid).Scan(&stocks, &alive); err != nil {
		return false, err
	}
	message := fmt.Sprintf("腳本計算中，還有 %d 檔；其他條件不成立的股票不用計算", stocks)
	if !alive {
		message = fmt.Sprintf("等待腳本計算服務啟動，還有 %d 檔", stocks)
	}
	_, err = w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+$3::interval,message=$2,updated_at=now() WHERE id=$1 AND state='running'`, jid, message, textsPause)
	return false, err
}

// calculatedTexts are what the scripts wrote on the stocks of a run without a
// result, by date and symbol, then script.
func (w ScreenWorker) calculatedTexts(ctx context.Context, rid int64) (map[[2]string]map[string]*ScriptText, error) {
	rows, err := w.S.DB.Query(ctx, `SELECT t.date::text,t.symbol,t.script,t.result FROM screening_texts t WHERE t.run_id=$1 AND t.state='done'
		AND NOT EXISTS (SELECT 1 FROM screening_results r WHERE (r.run_id,r.date,r.symbol)=(t.run_id,t.date,t.symbol))`, rid)
	if err != nil {
		return nil, err
	}
	out := map[[2]string]map[string]*ScriptText{}
	var date, symbol, script string
	var text ScriptText
	_, err = pgx.ForEachRow(rows, []any{&date, &symbol, &script, &text}, func() error {
		key, one := [2]string{date, symbol}, text
		if out[key] == nil {
			out[key] = map[string]*ScriptText{}
		}
		out[key][script] = &one
		text = ScriptText{}
		return nil
	})
	return out, err
}
