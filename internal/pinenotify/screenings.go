package pinenotify

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/research"
)

// The scripts of 快速選股 conditions (research.PineText): the screening worker
// leaves the stocks its other conditions do not decide in screening_texts,
// and this worker calculates them on the runners the notifications use.

// ScreeningsStep starts the stocks that wait, each as a runner comes free. It
// reports whether there were any.
func (w *Worker) ScreeningsStep(ctx context.Context) (bool, error) {
	if len(w.Batch) == 0 {
		tag, err := w.S.DB.Exec(ctx, `UPDATE screening_texts SET state='done',result=$1 WHERE state='queued'`,
			research.ScriptText{Status: "error", Texts: []Text{}, Error: "這個版本沒有安裝 Pine 執行環境", At: time.Now()})
		return tag.RowsAffected() > 0, err
	}
	worked := false
	for ctx.Err() == nil {
		var any bool
		if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM screening_texts WHERE `+wantedTexts+`)`).Scan(&any); err != nil || !any {
			return worked, err
		}
		var runner Runner
		select {
		case runner = <-w.shared():
		case <-ctx.Done():
			return worked, nil
		}
		one, err := w.claimText(ctx)
		if one == nil {
			w.shared() <- runner
			return worked, err
		}
		worked = true
		w.texts.Add(1)
		go func() {
			defer w.texts.Done()
			defer func() { w.shared() <- runner }()
			if err := w.screeningText(ctx, runner, *one); err != nil && ctx.Err() == nil {
				log.Printf("pine notify: screening %d %s: %v", one.run, one.symbol, err)
			}
		}()
	}
	return worked, nil
}

// wantedTexts: a screening that has been stopped no longer says that it wants
// its stocks.
const wantedTexts = `state='queued' AND wanted_at>now()-interval '45 seconds'`

type screeningText struct {
	run, user            int64
	date, symbol, script string
	source               string
}

// claimText takes the next stock: of the screening with the fewest being
// calculated, so a short one does not wait behind a whole market. The same
// script on the same stock and day is not calculated twice at once: the
// second then takes what the first kept.
func (w *Worker) claimText(ctx context.Context) (*screeningText, error) {
	var one screeningText
	err := w.S.DB.QueryRow(ctx, `WITH busy AS (SELECT run_id,count(*) FILTER (WHERE state='running') n FROM screening_texts WHERE state<>'done' GROUP BY run_id),
		next AS (SELECT q.run_id,q.date,q.symbol,q.script FROM screening_texts q JOIN busy USING(run_id) WHERE `+wantedTexts+`
			AND NOT EXISTS (SELECT 1 FROM screening_texts o WHERE o.state='running' AND (o.script,o.date,o.symbol)=(q.script,q.date,q.symbol))
			ORDER BY busy.n,q.run_id,q.date,q.symbol LIMIT 1 FOR UPDATE OF q SKIP LOCKED)
		UPDATE screening_texts t SET state='running' FROM next n, screening_runs r, pine_text_scripts s
		WHERE (t.run_id,t.date,t.symbol,t.script)=(n.run_id,n.date,n.symbol,n.script) AND r.id=t.run_id AND s.script=t.script
		RETURNING t.run_id,r.user_id,t.date::text,t.symbol,t.script,s.source`).Scan(&one.run, &one.user, &one.date, &one.symbol, &one.script, &one.source)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &one, nil
}

func (w *Worker) screeningText(ctx context.Context, runner Runner, one screeningText) error {
	text := research.ScriptText{Status: "error", Texts: []Text{}}
	if read, err := w.Read(ctx, one.user); err != nil {
		text.Error = err.Error()
	} else {
		run := Run{UserID: one.user, Date: one.date, Source: one.source, Bars: research.TextBars}
		out := w.calculate(ctx, runner, run, Target{Symbol: one.symbol}, read)
		text.Status, text.Error, text.Missing = out.status, out.failure, out.notes.MissingMinutes
		if out.texts != nil {
			text.Texts = out.texts
		}
		if text.At = time.Now(); out.notes.SharedAt != nil {
			text.At = *out.notes.SharedAt
		}
	}
	if ctx.Err() != nil {
		return nil // it is calculated again when the worker starts
	}
	_, err := w.S.DB.Exec(ctx, `UPDATE screening_texts SET state='done',result=$5 WHERE run_id=$1 AND date=$2 AND symbol=$3 AND script=$4`, one.run, one.date, one.symbol, one.script, text)
	return err
}

// ScreeningScriptStep reads what a script chosen for a condition can write. It
// reports whether one waited.
func (w *Worker) ScreeningScriptStep(ctx context.Context) (bool, error) {
	var script, source string
	var owner int64
	err := w.S.DB.QueryRow(ctx, `SELECT script,source,COALESCE(created_by,0) FROM pine_text_scripts WHERE analysis_state='pending' ORDER BY created_at LIMIT 1`).Scan(&script, &source, &owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	found, state, err := w.drawable(ctx, owner, source)
	if err != nil {
		return false, err
	}
	_, err = w.S.DB.Exec(ctx, `UPDATE pine_text_scripts SET analysis=$2,analysis_state=$3 WHERE script=$1 AND analysis_state='pending'`, script, found, state)
	return true, err
}
