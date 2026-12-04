package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
	"twstock/internal/provider"
)

// The former Pioneer Stock Board was merged into the emerging board in 2024.
// Its archives have a separate official endpoint; ordinary emerging queries
// cannot recover this history. Each date is checkpointed and safe to replay.
func (w *Worker) officialPSBStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("官方歷史補抓必須指定起訖日期")
		}
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		_, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT $1,'prices',date,date FROM calendar WHERE is_open
 AND date BETWEEN greatest($2::date,'2021-07-01') AND least($3::date,'2023-12-31')
 GROUP BY date ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='官方戰略新板歷史價量與股數補抓' WHERE id=$1 AND state='running'`, j.ID)
		if err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var id int64
	var date string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,start_date::text,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date,id LIMIT 1`, j.ID).Scan(&id, &date, &attempts)
	if err == pgx.ErrNoRows {
		return w.finish(ctx, j)
	}
	if err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(2 * time.Second):
	}
	var active bool
	if err = w.S.DB.QueryRow(ctx, "SELECT state='running' FROM jobs WHERE id=$1", j.ID).Scan(&active); err != nil || !active {
		return err
	}
	if _, err = w.S.DB.Exec(ctx, "UPDATE job_items SET state='running',attempts=attempts+1 WHERE id=$1", id); err != nil {
		return err
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "官方戰略新板價量與股數 · "+date)
	rows, err := provider.NewOfficial().Daily(ctx, "psb", date, false)
	if err == nil {
		_, err = w.saveOfficial(ctx, "psb", date, "prices", rows)
	}
	if err != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, "", "prices", date, date, "failed", 0, err.Error(), "tpex_psb_official")
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return err
	}
	status, msg := "fetched", "官方歷史原始價量與股數已保存；缺少的價格不填零"
	if len(rows) == 0 {
		status, msg = "no_data", "官方未回傳當日資料，保留缺口"
	}
	return w.itemSourceResult(ctx, j, id, "", "prices", date, date, status, len(rows), msg, "tpex_psb_official")
}
