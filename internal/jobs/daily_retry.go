package jobs

import (
	"context"
	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

func (w *Worker) scheduleDailyRetry(ctx context.Context) error {
	now := store.TaipeiNow()
	if now.Hour() < 22 {
		return nil
	}
	return w.retryDailyDate(ctx, now.Format("2006-01-02"))
}
func (w *Worker) retryDailyDate(ctx context.Context, date string) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	var root int64
	var end string
	e = tx.QueryRow(ctx, `SELECT id,params->>'end' FROM jobs WHERE kind='daily' AND COALESCE(params->>'purpose','')<>'release-daily' AND pipeline_id=id AND params->>'end'=$1 AND state IN ('completed','completed_with_errors')
 AND NOT EXISTS(SELECT 1 FROM job_dependencies d JOIN jobs p ON p.id=d.prerequisite_id WHERE d.job_id=jobs.id AND p.state NOT IN ('completed','completed_with_errors')) ORDER BY id DESC LIMIT 1`, date).Scan(&root, &end)
	if e == pgx.ErrNoRows {
		return nil
	}
	if e != nil {
		return e
	}
	key := "daily-gap-retry:" + end
	inserted, e := tx.Exec(ctx, `INSERT INTO settings(key,value) VALUES($1,'{}') ON CONFLICT DO NOTHING`, key)
	if e != nil {
		return e
	}
	if inserted.RowsAffected() == 0 {
		return nil
	}
	rows, e := tx.Query(ctx, `SELECT i.symbol,i.dataset,i.start_date::text,i.end_date::text FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE j.pipeline_id=$1 AND i.state IN ('failed','no_data')
 AND NOT (i.dataset IN ('broker','TaiwanStockBrokerDailyConcentration') AND EXISTS(SELECT 1 FROM effective_broker_daily b WHERE b.symbol=i.symbol AND b.date BETWEEN i.start_date AND i.end_date AND b.confirmed_no_trades) AND NOT EXISTS(SELECT 1 FROM prices p LEFT JOIN effective_broker_daily b USING(symbol,date) WHERE p.symbol=i.symbol AND p.date BETWEEN i.start_date AND i.end_date AND p.volume>0 AND b.symbol IS NULL))
 AND NOT (i.dataset='shares' AND EXISTS(SELECT 1 FROM shares s WHERE s.symbol=i.symbol AND s.date>=i.start_date AND s.date<=i.end_date AND s.issued>0))`, root)
	if e != nil {
		return e
	}
	items := []downloadItem{}
	for rows.Next() {
		var it downloadItem
		if e = rows.Scan(&it.Symbol, &it.Dataset, &it.Start, &it.End); e != nil {
			rows.Close()
			return e
		}
		items = append(items, it)
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	ids := map[string]int64{}
	for _, it := range items {
		kind := "datasets"
		purpose := "daily-gap-retry"
		if len(it.Dataset) > 9 && it.Dataset[:9] == "official:" {
			kind = "official"
			purpose = "daily-core"
		} else if full, ok := datasetNames[it.Dataset]; ok {
			it.Dataset = full
		}
		id := ids[kind]
		if id == 0 {
			if e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,pipeline_id,stage,checkpoint,message) VALUES($1,$2,$3,'core','{"prepared":true}','盤後缺口接續重試；尊重來源冷卻與額度限制') RETURNING id`, kind, marshal(Params{Purpose: purpose, End: end}), root).Scan(&id); e != nil {
				return e
			}
			ids[kind] = id
		}
		if _, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, id, it.Symbol, it.Dataset, it.Start, it.End); e != nil {
			return e
		}
	}
	for _, id := range ids {
		if _, e = tx.Exec(ctx, `UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=$1) WHERE id=$1`, id); e != nil {
			return e
		}
	}
	return tx.Commit(ctx)
}
