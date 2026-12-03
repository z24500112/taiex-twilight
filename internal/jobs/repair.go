package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

// QueueMainRepair only fills the current 20-session window. Historical bulk
// imports remain intact and continue after this focused repair finishes.
func QueueMainRepair(ctx context.Context, s *store.Store, end string) (int64, error) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(7712312)"); err != nil {
		return 0, err
	}
	var id int64
	err = tx.QueryRow(ctx, `SELECT id FROM jobs WHERE kind='datasets' AND params->>'purpose'='main-window' AND params->>'end'=$1 AND state IN ('queued','running','waiting','needs_input','paused') ORDER BY id LIMIT 1`, end).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != pgx.ErrNoRows {
		return 0, err
	}
	rows, err := tx.Query(ctx, `SELECT date::text FROM (SELECT date FROM calendar WHERE is_open AND date<=$1 UNION SELECT DISTINCT date FROM prices WHERE date<=$1) d ORDER BY date DESC LIMIT 20`, end)
	if err != nil {
		return 0, err
	}
	dates := []string{}
	for rows.Next() {
		var date string
		if err = rows.Scan(&date); err != nil {
			rows.Close()
			return 0, err
		}
		dates = append(dates, date)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return 0, err
	}
	if len(dates) != 20 {
		return 0, fmt.Errorf("尚未建立 20 個交易日，請先同步交易日曆")
	}
	start := dates[len(dates)-1]
	end = dates[0]
	p := Params{Start: start, End: end, Profile: "finmind", Purpose: "main-window", Datasets: []string{"TaiwanStockPrice", "TaiwanStockBrokerDailyConcentration"}}
	if err = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,checkpoint,message) VALUES('datasets',$1,'{"prepared":true}','優先補齊全市場主10／主20：近20個交易日行情與主力') RETURNING id`, marshal(p)).Scan(&id); err != nil {
		return 0, err
	}
	// Batch price requests also cover missing local prices. Emerging markets get
	// a per-symbol fallback because all-market source coverage can differ.
	for _, date := range dates {
		if _, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'','TaiwanStockPrice',$2,$2)`, id, date); err != nil {
			return 0, err
		}
	}
	_, err = tx.Exec(ctx, `WITH targets AS (
 SELECT i.symbol,i.market,count(p.date) AS price_days,count(b.date) AS broker_days
 FROM instruments i CROSS JOIN unnest($2::text[]) d(date)
 LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date::date
 LEFT JOIN effective_broker_daily b ON b.symbol=i.symbol AND b.date=d.date::date
 WHERE i.kind='stock' AND (i.delisted_on IS NULL OR i.delisted_on>=$4::date)
 GROUP BY i.symbol,i.market
 ) INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1::bigint,symbol,'TaiwanStockBrokerDailyConcentration',$3::date,$4::date FROM targets WHERE broker_days<20
 UNION ALL SELECT $1::bigint,symbol,'TaiwanStockPrice',$3::date,$4::date FROM targets WHERE market='emerging' AND price_days<20`, id, dates, start, end)
	if err != nil {
		return 0, err
	}
	// Refresh already-complete symbols too; their cached analysis may predate a
	// previous import. Data changes during the repair queue another refresh.
	_, err = tx.Exec(ctx, `INSERT INTO analysis_refresh(symbol,from_date)
 SELECT symbol,$1 FROM instruments WHERE kind='stock' AND (delisted_on IS NULL OR delisted_on>=$1::date)
 ON CONFLICT(symbol) DO UPDATE SET through_date=NULL,from_date=LEAST(analysis_refresh.from_date,excluded.from_date)`, end)
	if err != nil {
		return 0, err
	}
	if _, err = tx.Exec(ctx, `UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=$1) WHERE id=$1`, id); err != nil {
		return 0, err
	}
	return id, tx.Commit(ctx)
}
