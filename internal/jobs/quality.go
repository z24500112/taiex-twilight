package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"twstock/internal/quality"
	"twstock/internal/store"
)

func queueGroupQuality(ctx context.Context, tx pgx.Tx, day string, symbols []string) error {
	if len(symbols) == 0 || day == "" {
		return nil
	}
	id, err := groupJob(ctx, tx, "quality_audit", Params{Purpose: "auto-quality", End: day}, "分批查核已更新的標的")
	if err != nil {
		return err
	}
	dates := datesFor(symbols, day)
	return addGroupItems(ctx, tx, id, "quality", symbols, dates, dates)
}

func (w *Worker) qualityStep(ctx context.Context, j job) error {
	if j.Grouped && j.Params.Purpose == "auto-quality" {
		return w.groupQualityStep(ctx, j)
	}
	if j.Params.Purpose == "deferred-quality" {
		if err := quality.RefreshPendingBatch(ctx, w.S, 4); err != nil {
			return err
		}
		_, err := w.S.DB.Exec(ctx, `WITH remaining AS (SELECT EXISTS(SELECT 1 FROM quality_refresh) AND EXISTS(SELECT 1 FROM prices) AS more)
 UPDATE jobs SET state=CASE WHEN more THEN 'queued' ELSE 'completed' END,done=done+1,total=done+1,
 message=CASE WHEN more THEN '等待下一批歷史缺漏查核' ELSE '歷史缺漏查核完成' END,updated_at=now(),next_run=now(),lease_until=NULL FROM remaining WHERE id=$1 AND state='running'`, j.ID)
		return err
	}
	end := j.Params.End
	var e error
	if end == "" {
		end, e = quality.Latest(ctx, w.S)
		if e != nil {
			return e
		}
	}
	if end == "" {
		return fmt.Errorf("尚無正式行情可查核")
	}
	sources := map[string]string{}
	if j.Params.Purpose != "auto-quality" {
		sources = quality.RefreshEvents(ctx, w.S)
	}
	count, e := quality.Audit(ctx, w.S, end, j.Params.Symbols)
	if e != nil {
		return e
	}
	// Historical invalidations have their own checkpoint. Keep them outside the
	// daily audit and resume through the normal calculation lane.
	if j.Params.Purpose == "daily-quality" || j.Params.Purpose == "auto-quality" {
		e = w.ensureDeferredQuality(ctx)
	} else {
		e = quality.RefreshPending(ctx, w.S)
	}
	if e != nil {
		return e
	}
	failed := 0
	for _, msg := range sources {
		if msg != "" {
			failed++
		}
	}
	state := "completed"
	message := "主10／主20缺漏查核完成"
	if failed > 0 {
		state = "completed_with_errors"
		message = "本機查核完成；部分官方事件來源更新失敗，保留前次證據"
	}
	_, e = w.S.DB.Exec(ctx, `UPDATE jobs SET state=$2,done=$3,total=$3,failed=$4,report=$5,message=$6,lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID, state, count, failed, marshal(map[string]any{"date": end, "sources": sources}), message)
	if e == nil && w.Redis != nil {
		w.Redis.Incr(ctx, "query_generation")
	}
	if e == nil {
		e = w.S.ResolveSourceFailures(ctx)
	}
	return e
}
func (w *Worker) scheduleQuality(ctx context.Context) {
	day, e := quality.Latest(ctx, w.S)
	if e != nil || day == "" {
		return
	}
	now := store.TaipeiNow()
	suffix := "daily"
	if now.Hour() == 22 {
		suffix = "retry"
	}
	key := "quality-audit:" + day + ":" + suffix
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return
	}
	defer tx.Rollback(ctx)
	result, e := tx.Exec(ctx, `INSERT INTO settings(key,value) VALUES($1,'{}') ON CONFLICT DO NOTHING`, key)
	if e != nil || result.RowsAffected() == 0 {
		return
	}
	if _, e = tx.Exec(ctx, `INSERT INTO jobs(kind,params,message) VALUES('quality_audit',$1,'更新交易事件並查核主10／主20窗口')`, marshal(Params{End: day, Purpose: "scheduled-quality"})); e == nil {
		tx.Commit(ctx)
	}
}

func (w *Worker) groupQualityStep(ctx context.Context, j job) error {
	var symbols []string
	err := w.S.DB.QueryRow(ctx, `SELECT coalesce(array_agg(symbol),'{}') FROM (SELECT symbol FROM job_items
 WHERE job_id=$1 AND state='pending' ORDER BY next_run,id LIMIT 64) batch`, j.ID).Scan(&symbols)
	if err != nil {
		return err
	}
	if len(symbols) > 0 {
		if _, err = quality.Audit(ctx, w.S, j.Params.End, symbols); err != nil {
			return err
		}
		_, err = w.S.DB.Exec(ctx, `WITH checked AS (UPDATE job_items SET state='fetched',finished_at=now(),message='已查核'
 WHERE job_id=$1 AND symbol=ANY($2) AND state='pending' RETURNING id)
 UPDATE jobs SET done=done+(SELECT count(*) FROM checked),updated_at=now() WHERE id=$1`, j.ID, symbols)
		if err != nil {
			return err
		}
		if w.Redis != nil {
			w.Redis.Incr(ctx, "query_generation")
		}
	}
	if err := w.ensureDeferredQuality(ctx); err != nil {
		return err
	}
	return w.settleItems(ctx, j)
}

func (w *Worker) ensureDeferredQuality(ctx context.Context) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		var needed bool
		err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM quality_refresh) AND NOT EXISTS(SELECT 1 FROM jobs
 WHERE params->>'purpose'='deferred-quality' AND state IN ('queued','running','waiting','paused','needs_input'))`).Scan(&needed)
		if err != nil || !needed {
			return err
		}
		id, err := groupJob(ctx, tx, "quality_audit", Params{Purpose: "deferred-quality"}, "等待歷史缺漏查核")
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE jobs SET state='queued',next_run=now() WHERE id=$1 AND state IN ('completed','completed_with_errors')", id)
		return err
	})
}
