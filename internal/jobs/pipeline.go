package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
	"twstock/internal/provider"
)

const terminalJobs = "('completed','completed_with_errors')"

// Called by the single download coordinator. New daily runs and unfinished
// legacy daily jobs both receive durable successor jobs, exactly once.
func (w *Worker) advancePipelines(ctx context.Context) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712311)`); e != nil {
		return e
	}
	rows, e := tx.Query(ctx, `SELECT j.id,COALESCE(j.params->>'start',''),COALESCE(j.params->>'end','') FROM jobs j
 WHERE j.kind='daily' AND j.checkpoint->>'closed_session' IS DISTINCT FROM 'true' AND j.pipeline_id=j.id AND j.state IN ('completed','completed_with_errors')
 AND NOT EXISTS(SELECT 1 FROM dataset_schedule_runs sr WHERE sr.pipeline_id=j.id AND sr.state NOT IN ('completed','completed_with_errors') AND NOT first_pass_deferred(sr.job_id))
 AND NOT EXISTS(SELECT 1 FROM postclose_release_status r WHERE r.day=(j.params->>'end')::date AND r.source IN ('stock','chips')
 AND r.state NOT IN ('completed','completed_with_errors'))
 AND NOT EXISTS(SELECT 1 FROM jobs a WHERE a.pipeline_id=j.id AND a.stage='analysis')
 AND NOT EXISTS(SELECT 1 FROM job_dependencies d JOIN jobs p ON p.id=d.prerequisite_id WHERE d.job_id=j.id AND p.state NOT IN ('completed','completed_with_errors') AND NOT first_pass_deferred(p.id))
 ORDER BY j.id FOR UPDATE`)
	if e != nil {
		return e
	}
	type root struct {
		ID         int64
		Start, End string
	}
	roots := []root{}
	for rows.Next() {
		var r root
		if e = rows.Scan(&r.ID, &r.Start, &r.End); e != nil {
			rows.Close()
			return e
		}
		roots = append(roots, r)
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	for _, r := range roots {
		var a, q int64
		if e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,pipeline_id,stage,message,checkpoint) VALUES('recalculate',$1,$2,'analysis','核心匯入完成，集中重算受影響股票','{"prepared":true}') RETURNING id`, marshal(Params{Purpose: "daily-analysis", Profile: "finmind", Start: r.Start, End: r.End}), r.ID).Scan(&a); e != nil {
			return e
		}
		// Consume the scheduled window. Preserve an earlier invalidation for the
		// background recalculation after this post-close cycle.
		if _, e = tx.Exec(ctx, `WITH scheduled_window AS MATERIALIZED (SELECT $2::date lo,$3::date hi FROM postclose_days WHERE day=$3 AND finished_at IS NULL),
 targets AS MATERIALIZED (
 SELECT a.symbol,a.from_date,w.lo,w.hi FROM analysis_refresh a LEFT JOIN scheduled_window w ON true
 WHERE NOT EXISTS(SELECT 1 FROM jobs root WHERE root.id=(SELECT pipeline_id FROM jobs WHERE id=$1) AND root.params->>'purpose'='release-daily')
 AND (w.lo IS NULL OR a.from_date BETWEEN w.lo AND w.hi OR
 (a.from_date<w.lo AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=a.symbol AND p.date BETWEEN w.lo AND w.hi)))
 FOR UPDATE OF a
 ), consumed AS (DELETE FROM analysis_refresh a USING targets t WHERE a.symbol=t.symbol AND
 (t.lo IS NULL OR (t.from_date>=t.lo AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=t.symbol AND p.date>t.hi))))
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1,symbol,'analysis',greatest(from_date,lo),coalesce(hi,'2999-12-31') FROM targets`, a, r.Start, r.End); e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, `UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=$1) WHERE id=$1`, a); e != nil {
			return e
		}
		if e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,pipeline_id,stage,message) VALUES('quality_audit',$1,$2,'quality','等待核心分析重算完成後查核') RETURNING id`, marshal(Params{End: r.End, Purpose: "daily-quality"}), r.ID).Scan(&q); e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO job_dependencies(job_id,prerequisite_id) VALUES($1,$2),($3,$1)`, a, r.ID, q); e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}

func (w *Worker) prepareDailyItems(ctx context.Context, tx pgx.Tx, j job, symbols []string, paid bool) error {
	if _, e := tx.Exec(ctx, `UPDATE jobs SET pipeline_id=id,stage='core' WHERE id=$1`, j.ID); e != nil {
		return e
	}
	if j.Params.Purpose == "release-daily" {
		day, _ := time.Parse("2006-01-02", j.Params.End)
		for _, s := range provider.ReleaseSchedules() {
			if !s.Core {
				continue
			}
			if _, e := tx.Exec(ctx, `INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,pipeline_id) VALUES($1,$2,$3,$4) ON CONFLICT(dataset,target_date) DO UPDATE SET pipeline_id=excluded.pipeline_id`, s.Dataset, j.Params.End, s.Due(day), j.ID); e != nil {
				return e
			}
		}
		_, e := tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',params=$2,message='依資料集發布時刻等待核心匯入' WHERE id=$1`, j.ID, marshal(j.Params))
		return e
	}
	dates, e := tx.Query(ctx, `SELECT DISTINCT date::text FROM calendar WHERE is_open AND date BETWEEN $1 AND $2 ORDER BY 1`, j.Params.Start, j.Params.End)
	if e != nil {
		return e
	}
	list := []string{}
	for dates.Next() {
		var d string
		if e = dates.Scan(&d); e != nil {
			dates.Close()
			return e
		}
		list = append(list, d)
	}
	dates.Close()
	if e = dates.Err(); e != nil {
		return e
	}
	for _, day := range list {
		var child int64
		if e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,pipeline_id,stage,message) VALUES('official',$1,$2,'core','每日官方整批更新') RETURNING id`, marshal(Params{End: day, Purpose: "daily-core"}), j.ID).Scan(&child); e != nil {
			return e
		}
		for _, part := range []string{"twse:prices", "twse:institutions", "tpex:prices", "tpex:institutions", "twse:shares", "emerging:shares", "emerging:prices"} {
			if _, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'',$2,$3,$3)`, child, "official:"+part, day); e != nil {
				return e
			}
		}
		if _, e = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=7 WHERE id=$1`, child); e != nil {
			return e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO job_dependencies(job_id,prerequisite_id) VALUES($1,$2)`, j.ID, child); e != nil {
			return e
		}
		// Supported all-market endpoints: one request per dataset/date, not per stock.
		for _, ds := range []string{"TaiwanStockPrice", "TaiwanStockInstitutionalInvestorsBuySell", "TaiwanStockShareholding"} {
			if _, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'',$2,$3,$3) ON CONFLICT DO NOTHING`, j.ID, ds, day); e != nil {
				return e
			}
		}
	}
	if paid {
		for _, symbol := range symbols {
			if _, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,'TaiwanStockBrokerDailyConcentration',$3,$4) ON CONFLICT DO NOTHING`, j.ID, symbol, j.Params.Start, j.Params.End); e != nil {
				return e
			}
		}
	}
	// Commit preparation with its children, so a restart cannot recreate them.
	_, e = tx.Exec(ctx, `UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=$1),params=$2,checkpoint=jsonb_build_object('prepared',true,'warmup_start',$3::text) WHERE id=$1`, j.ID, marshal(j.Params), j.Params.Start)
	return e
}

func (w *Worker) dailyWindow(ctx context.Context, j *job) error {
	var start string
	e := w.S.DB.QueryRow(ctx, `SELECT COALESCE(min(date)::text,'') FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$1 ORDER BY date DESC LIMIT 5) d`, j.Params.End).Scan(&start)
	if e != nil {
		return e
	}
	if start == "" {
		return fmt.Errorf("交易日曆沒有可用的五日窗口")
	}
	// Also cover missed trading days after the last successfully ingested daily run.
	var previous *string
	if e = w.S.DB.QueryRow(ctx, `SELECT max(params->>'end') FROM jobs WHERE kind='daily' AND id<>$1 AND state IN ('completed','completed_with_errors') AND params->>'end'<$2`, j.ID, j.Params.End).Scan(&previous); e != nil {
		return e
	}
	if previous != nil {
		var missed *string
		if e = w.S.DB.QueryRow(ctx, `SELECT min(date)::text FROM calendar WHERE is_open AND date>$1 AND date<=$2`, *previous, j.Params.End).Scan(&missed); e != nil {
			return e
		}
		if missed != nil && *missed < start {
			start = *missed
		}
	}
	j.Params.Start = start
	if j.Params.Purpose != "release-daily" {
		j.Params.Purpose = "daily-v2"
	}
	return nil
}
