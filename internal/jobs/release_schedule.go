package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
	"twstock/internal/provider"
)

// The coordinator is the sole dispatcher. Expected releases are persistent before
// their deadlines; jobs are created only once due, under the same transaction.
func (w *Worker) scheduleReleases(ctx context.Context, now time.Time) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(7712340)"); e != nil {
		return e
	}
	var from string
	e = tx.QueryRow(ctx, `SELECT least(COALESCE((SELECT max(target_date)::text FROM dataset_schedule_runs),(SELECT value#>>'{}' FROM settings WHERE key='dataset-release-epoch'),$1),(SELECT min(d.day)::text FROM postclose_days d JOIN postclose_releases r USING(day) WHERE d.finished_at IS NULL AND r.source IN ('pipeline','stock')),$1)`, now.Format("2006-01-02")).Scan(&from)
	if e != nil {
		return e
	}
	first, e := time.ParseInLocation("2006-01-02", from, now.Location())
	if e != nil {
		return e
	}
	for day := first; !day.After(now); day = day.AddDate(0, 0, 1) {
		date := day.Format("2006-01-02")
		var open, closed bool
		if e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND is_open),EXISTS(SELECT 1 FROM market_holidays WHERE date=$1) OR EXISTS(SELECT 1 FROM calendar WHERE date=$1 AND market='all' AND NOT is_open)`, date).Scan(&open, &closed); e != nil {
			return e
		}
		var root int64
		var prepared bool
		var purpose, start string
		e = tx.QueryRow(ctx, `SELECT id,COALESCE((checkpoint->>'prepared')::boolean,false),COALESCE(params->>'purpose',''),COALESCE(params->>'start','') FROM jobs WHERE kind='daily' AND params->>'end'=$1 ORDER BY id DESC LIMIT 1`, date).Scan(&root, &prepared, &purpose, &start)
		if e != nil && e != pgx.ErrNoRows {
			return e
		}
		price, _ := provider.Lookup("TaiwanStockPrice")
		schedule := provider.Schedule(price)
		if root == 0 && schedule.Allowed(day, open, closed) && !now.Before(schedule.Due(day)) {
			start = day.AddDate(0, 0, -10).Format("2006-01-02")
			e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,message,stage) VALUES('daily',$1,'同步交易日曆與標的，等待各核心資料發布','core') RETURNING id`, marshal(Params{Purpose: "release-daily", Start: start, End: date})).Scan(&root)
			if e != nil {
				return e
			}
			if _, e = tx.Exec(ctx, "UPDATE jobs SET pipeline_id=id WHERE id=$1", root); e != nil {
				return e
			}
			purpose = "release-daily"
		}
		for _, s := range provider.ReleaseSchedules() {
			if s.OnDemand || !s.Allowed(day, open, closed) {
				continue
			}
			if s.Core && (!prepared || root == 0) {
				continue
			}
			// Core master refresh already fetched these once for this trading day.
			if s.Dataset == "TaiwanStockInfo" || s.Dataset == "TaiwanStockDelisting" {
				if root > 0 {
					if _, e = tx.Exec(ctx, `INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,job_id,state,started_at,finished_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN 'completed' ELSE 'queued' END,(SELECT started_at FROM jobs WHERE id=$4),CASE WHEN $5 THEN $6::timestamptz END) ON CONFLICT(dataset,target_date) DO UPDATE SET job_id=COALESCE(dataset_schedule_runs.job_id,excluded.job_id),state=excluded.state,started_at=excluded.started_at,finished_at=COALESCE(dataset_schedule_runs.finished_at,excluded.finished_at)`, s.Dataset, date, s.Due(day), root, prepared, now); e != nil {
						return e
					}
					continue
				}
			}
			var pipeline any
			if s.Core {
				pipeline = root
			}
			if _, e = tx.Exec(ctx, `INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,pipeline_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, s.Dataset, date, s.Due(day), pipeline); e != nil {
				return e
			}
			if s.Core && purpose != "release-daily" {
				if _, e = tx.Exec(ctx, `UPDATE dataset_schedule_runs SET job_id=$3 WHERE dataset=$1 AND target_date=$2 AND job_id IS NULL`, s.Dataset, date, root); e != nil {
					return e
				}
				continue
			}
		}
	}
	trading := []string{}
	for _, s := range provider.ReleaseSchedules() {
		if s.TradingDays {
			trading = append(trading, s.Dataset)
		}
	}
	if _, e = tx.Exec(ctx, `UPDATE dataset_schedule_runs r SET state='completed_with_errors',finished_at=$1,checked_at=$1
          WHERE r.job_id IS NULL AND r.state='scheduled' AND r.dataset=ANY($2::text[]) AND
          (EXISTS(SELECT 1 FROM market_holidays h WHERE h.date=r.target_date) OR
          EXISTS(SELECT 1 FROM calendar c WHERE c.date=r.target_date AND c.market='all' AND NOT c.is_open))`, now, trading); e != nil {
		return e
	}
	// Adopt still-running legacy extension batches once, without duplicating work.
	if _, e = tx.Exec(ctx, `UPDATE dataset_schedule_runs r SET job_id=j.id FROM jobs j WHERE r.job_id IS NULL AND NOT (r.dataset IN ('TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockShareholding','TaiwanStockBrokerDailyConcentration','official-core')) AND j.kind='datasets' AND j.params->'datasets' ? r.dataset AND (j.params->'datasets'=jsonb_build_array(r.dataset) OR NOT EXISTS(SELECT 1 FROM postclose_days WHERE day=r.target_date AND finished_at IS NULL)) AND j.params->>'end'=r.target_date::text AND j.message='Sponsor 排程補抓／盤後校正'`); e != nil {
		return e
	}
	rows, e := tx.Query(ctx, `SELECT r.id,r.dataset,r.target_date::text,r.pipeline_id,COALESCE(j.params->>'start',r.target_date::text) FROM dataset_schedule_runs r LEFT JOIN jobs j ON j.id=r.pipeline_id WHERE r.dataset<>'TaiwanStockKBar' AND r.job_id IS NULL AND r.state NOT IN ('completed','completed_with_errors') AND r.due_at<=$1 AND (j.id IS NULL OR j.state<>'paused') ORDER BY r.due_at,r.id FOR UPDATE OF r`, now)
	if e != nil {
		return e
	}
	type ready struct {
		ID            int64
		Dataset, Date string
		Root          *int64
		Start         string
	}
	list := []ready{}
	for rows.Next() {
		var r ready
		if e = rows.Scan(&r.ID, &r.Dataset, &r.Date, &r.Root, &r.Start); e != nil {
			rows.Close()
			return e
		}
		list = append(list, r)
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	for _, r := range list {
		var jobID int64
		if r.Dataset == "official-core" {
			e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,pipeline_id,stage,message,checkpoint) VALUES('official',$1,$2,'core','發布後官方核對','{"prepared":true}') RETURNING id`, marshal(Params{Purpose: "daily-core", Start: r.Start, End: r.Date}), r.Root).Scan(&jobID)
			if e != nil {
				return e
			}
			_, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) SELECT $1,'','official:'||p,cal.date,cal.date FROM(SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $2 AND $3)cal CROSS JOIN unnest(ARRAY['twse:prices','twse:institutions','tpex:prices','tpex:institutions','twse:shares','emerging:shares','emerging:prices'])p`, jobID, r.Start, r.Date)
			if e == nil {
				_, e = tx.Exec(ctx, "UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=$1) WHERE id=$1", jobID)
			}
		} else if r.Dataset == provider.MOPSConferenceSchedule {
			e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,stage,message) VALUES('mops-conferences',$1,'extension','發布後更新：公開資訊觀測站法人說明會') RETURNING id`,
				marshal(Params{Purpose: "mops-conferences", Start: r.Date, End: r.Date, Datasets: []string{MOPSConferenceDataset}})).Scan(&jobID)
		} else if r.Dataset == provider.MOPSFunctionSchedule {
			e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,stage,message) VALUES('mops-function',$1,'extension','發布後更新：財報附註功能別費用') RETURNING id`,
				marshal(Params{Purpose: "mops-function", Start: mopsReleaseStart(r.Date), End: r.Date, Datasets: []string{MOPSFunctionDataset}})).Scan(&jobID)
		} else if r.Dataset == provider.MOPSIncomeSchedule {
			e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,stage,message) VALUES('mops-income',$1,'extension','發布後更新：公開資訊觀測站綜合損益表') RETURNING id`,
				marshal(Params{Purpose: "mops-income", Start: mopsReleaseStart(r.Date), End: r.Date, Datasets: []string{MOPSIncomeDataset}})).Scan(&jobID)
		} else {
			d, ok := provider.Lookup(r.Dataset)
			if !ok {
				return fmt.Errorf("unknown scheduled dataset")
			}
			if r.Root == nil {
				t, _ := time.Parse("2006-01-02", r.Date)
				r.Start = t.AddDate(0, 0, -7).Format("2006-01-02")
			}
			if d.Frequency == "weekly" && d.ID != "TaiwanStockWeekPrice" {
				t, _ := time.Parse("2006-01-02", r.Date)
				r.Start = t.AddDate(0, 0, -14).Format("2006-01-02")
			}
			stage := "extension"
			if r.Root != nil {
				stage = "core"
			}
			params := Params{Purpose: "release-dataset", Start: r.Start, End: r.Date, Datasets: []string{r.Dataset}}
			if d.AheadDays > 0 {
				// Announced dividends are dated by their future record date.
				t, _ := time.Parse(time.DateOnly, r.Date)
				params.End = t.AddDate(0, 0, d.AheadDays).Format(time.DateOnly)
			}
			if r.Dataset == "TaiwanStockTradingDailyReport" {
				params.Purpose = "tracked-branches"
				rows, err := tx.Query(ctx, `SELECT DISTINCT symbol FROM (SELECT w.symbol FROM watchlists w JOIN users u ON u.id=w.user_id WHERE u.role='admin' AND u.status='active' UNION SELECT i.symbol FROM research_interest i JOIN users u ON u.id=i.user_id WHERE u.role='admin' AND u.status='active' AND i.viewed_at >= $1::timestamptz - interval '7 days') t WHERE EXISTS(SELECT 1 FROM instruments ins WHERE ins.symbol=t.symbol AND ins.kind IN ('stock','etf')) ORDER BY symbol`, now)
				if err != nil {
					return err
				}
				params.Symbols = []string{}
				for rows.Next() {
					var symbol string
					if err = rows.Scan(&symbol); err != nil {
						rows.Close()
						return err
					}
					params.Symbols = append(params.Symbols, symbol)
				}
				rows.Close()
				if err = rows.Err(); err != nil {
					return err
				}
				if len(params.Symbols) == 0 {
					if _, err = tx.Exec(ctx, "UPDATE dataset_schedule_runs SET state='completed',finished_at=$2,checked_at=$2 WHERE id=$1", r.ID, now); err != nil {
						return err
					}
					continue
				}
				// Match the longest chart/research window, including the cutoff day.
				if err = tx.QueryRow(ctx, `SELECT min(date)::text FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$1 ORDER BY date DESC LIMIT 30)t`, r.Date).Scan(&params.Start); err != nil {
					return err
				}
			}
			e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,pipeline_id,stage,message) VALUES('datasets',$1,$2,$3,$4) RETURNING id`, marshal(params), r.Root, stage, "發布後更新："+d.Name).Scan(&jobID)
		}
		if e != nil {
			return e
		}
		if r.Root != nil {
			if _, e = tx.Exec(ctx, "INSERT INTO job_dependencies(job_id,prerequisite_id) VALUES($1,$2) ON CONFLICT DO NOTHING", r.Root, jobID); e != nil {
				return e
			}
		}
		if _, e = tx.Exec(ctx, "UPDATE dataset_schedule_runs SET job_id=$2,state='queued',checked_at=$3 WHERE id=$1", r.ID, jobID, now); e != nil {
			return e
		}
	}
	if _, e = tx.Exec(ctx, `UPDATE dataset_schedule_runs r SET state=j.state,started_at=j.started_at,finished_at=CASE WHEN j.state IN ('completed','completed_with_errors') THEN j.updated_at END,next_retry=CASE WHEN j.state IN ('waiting','queued') THEN j.next_run END,attempt=COALESCE((SELECT max(attempts) FROM job_items WHERE job_id=j.id),0),checked_at=$1 FROM jobs j WHERE r.job_id=j.id AND r.dataset<>'TaiwanStockKBar' AND NOT (j.kind='daily' AND j.checkpoint->>'closed_session' IS DISTINCT FROM 'true' AND r.dataset IN ('TaiwanStockInfo','TaiwanStockDelisting'))`, now); e != nil {
		return e
	}
	return tx.Commit(ctx)
}
