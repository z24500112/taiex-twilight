package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
	"twstock/internal/provider"
)

// Reconcile missing institutional rows with explicit exchange rows. An omitted
// stock remains missing; neither a successful full-market response nor a price
// record is evidence that all six institutional buy/sell values were zero.
func (w *Worker) saveOfficialInstitutionGaps(ctx context.Context, market, date string, rows []map[string]any) (int, error) {
	missing, err := w.S.DB.Query(ctx, `SELECT p.symbol FROM prices p LEFT JOIN institutional i USING(symbol,date) WHERE p.date=$1 AND (i.symbol IS NULL OR i.foreign_buy IS NULL OR i.foreign_sell IS NULL OR i.trust_buy IS NULL OR i.trust_sell IS NULL)`, date)
	if err != nil {
		return 0, err
	}
	wanted := map[string]bool{}
	for missing.Next() {
		var s string
		if err = missing.Scan(&s); err != nil {
			missing.Close()
			return 0, err
		}
		wanted[s] = true
	}
	missing.Close()
	if err = missing.Err(); err != nil {
		return 0, err
	}
	filtered := []map[string]any{}
	fields := []string{"投信買進股數", "投信賣出股數", "外資合計買進股數", "外資合計賣出股數", "自營商合計買進股數", "自營商合計賣出股數"}
	if market == "twse" {
		fields = []string{"投信買進股數", "投信賣出股數", "外陸資買進股數(不含外資自營商)", "外陸資賣出股數(不含外資自營商)", "外資自營商買進股數", "外資自營商賣出股數", "自營商買進股數(自行買賣)", "自營商賣出股數(自行買賣)", "自營商買進股數(避險)", "自營商賣出股數(避險)"}
	}
	for _, r := range rows {
		if wanted[provider.S(r, "stock_id")] {
			for _, field := range fields {
				if n := provider.I(r, field); n == nil || *n < 0 {
					return 0, fmt.Errorf("官方法人回應缺少有效股數：%s", field)
				}
			}
			filtered = append(filtered, r)
		}
	}
	if len(filtered) == 0 {
		return 0, nil
	}
	_, err = w.saveOfficial(ctx, market, date, "institutions", filtered)
	return len(filtered), err
}

func (w *Worker) saveOfficialPriceGaps(ctx context.Context, market, date string, rows []map[string]any) (int, error) {
	missing, err := w.S.DB.Query(ctx, `SELECT i.symbol FROM instruments i WHERE i.kind IN ('stock','etf') AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date=$1)`, date)
	if err != nil {
		return 0, err
	}
	wanted := map[string]bool{}
	for missing.Next() {
		var s string
		if err = missing.Scan(&s); err != nil {
			missing.Close()
			return 0, err
		}
		wanted[s] = true
	}
	missing.Close()
	if err = missing.Err(); err != nil {
		return 0, err
	}
	filtered := []map[string]any{}
	for _, r := range rows {
		if wanted[provider.S(r, "stock_id")] {
			filtered = append(filtered, r)
		}
	}
	if len(filtered) == 0 {
		return 0, nil
	}
	report, err := w.saveOfficial(ctx, market, date, "prices", filtered)
	if err != nil {
		return 0, err
	}
	return report["added_or_updated"].(int), nil
}

func (w *Worker) saveEmergingShareGaps(ctx context.Context, date string, rows []map[string]any) (int, error) {
	missing, err := w.S.DB.Query(ctx, `SELECT i.symbol FROM instruments i WHERE i.kind='stock' AND NOT EXISTS(SELECT 1 FROM shares s WHERE s.symbol=i.symbol AND s.date=$1 AND s.source<>'tpex_emerging_official')`, date)
	if err != nil {
		return 0, err
	}
	wanted := map[string]bool{}
	for missing.Next() {
		var symbol string
		if err = missing.Scan(&symbol); err != nil {
			missing.Close()
			return 0, err
		}
		wanted[symbol] = true
	}
	missing.Close()
	if err = missing.Err(); err != nil {
		return 0, err
	}
	filtered := []map[string]any{}
	for _, row := range rows {
		if wanted[provider.S(row, "stock_id")] {
			filtered = append(filtered, row)
		}
	}
	if len(filtered) == 0 {
		return 0, nil
	}
	report, err := w.saveOfficial(ctx, "tpex_emerging", date, "shares", filtered)
	if err != nil {
		return 0, err
	}
	return report["added_or_updated"].(int), nil
}

func (w *Worker) officialHistoryGapStep(ctx context.Context, j job) error {
	if !j.Prepared {
		if j.Params.Start == "" || j.Params.End == "" {
			return fmt.Errorf("官方歷史查核必須指定起訖日期")
		}
		tx, err := w.S.DB.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		_, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT $1,'prices',d.date,d.date FROM instruments i
 JOIN LATERAL(SELECT min(date) AS first_price FROM prices WHERE symbol=i.symbol)p0 ON true
 JOIN (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $2 AND $3)d
 ON d.date>=greatest($2::date,least(i.listed_on,p0.first_price)) AND d.date<coalesce(i.delisted_on,'2999-12-31')
 LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=d.date
 WHERE i.market IN ('twse','tpex') AND p.symbol IS NULL AND NOT EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=i.symbol AND e.kind='suspension' AND e.start_date<=d.date AND (e.resume_date IS NULL OR e.resume_date>d.date))
 GROUP BY d.date ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT $1,'institutions',p.date,p.date FROM prices p LEFT JOIN institutional i USING(symbol,date)
 WHERE p.date BETWEEN $2 AND $3 AND p.market IN ('twse','tpex') AND (i.symbol IS NULL OR i.foreign_buy IS NULL OR i.foreign_sell IS NULL OR i.trust_buy IS NULL OR i.trust_sell IS NULL)
 GROUP BY p.date ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO job_items(job_id,dataset,start_date,end_date)
 SELECT $1,'shares',date,date FROM calendar WHERE is_open AND date BETWEEN $2 AND $3
 GROUP BY date ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',total=(SELECT count(*) FROM job_items WHERE job_id=$1),state='queued',message='逐日交叉核對上市櫃官方行情與法人缺口' WHERE id=$1 AND state='running'`, j.ID)
		if err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	var id int64
	var date, ds string
	var attempts int
	err := w.S.DB.QueryRow(ctx, `SELECT id,start_date::text,dataset,attempts FROM job_items WHERE job_id=$1 AND state IN `+sequentialItemStates+` ORDER BY start_date DESC,id LIMIT 1`, j.ID).Scan(&id, &date, &ds, &attempts)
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
	if ds == "shares" {
		w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "興櫃官方歷史發行股數補抓 · "+date)
		rows, err := provider.NewOfficial().EmergingShares(ctx, date)
		added := 0
		if err == nil {
			added, err = w.saveEmergingShareGaps(ctx, date, rows)
		}
		if err != nil {
			if attempts >= 2 {
				return w.itemSourceResult(ctx, j, id, "", ds, date, date, "failed", 0, err.Error(), "tpex_emerging_official")
			}
			w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
			return err
		}
		return w.itemSourceResult(ctx, j, id, "", ds, date, date, "fetched", added, "官方當日發行股數已保存；保留既有其他來源", "tpex_emerging_official")
	}
	if ds == "emerging_prices" {
		w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "興櫃官方歷史行情缺口交叉核對 · "+date)
		rows, err := provider.NewOfficial().Daily(ctx, "emerging", date, false)
		added := 0
		if err == nil {
			added, err = w.saveOfficialPriceGaps(ctx, "tpex_emerging", date, rows)
		}
		if err != nil {
			if attempts >= 2 {
				return w.itemSourceResult(ctx, j, id, "", ds, date, date, "failed", 0, err.Error(), "tpex_emerging_official")
			}
			w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
			return err
		}
		return w.itemSourceResult(ctx, j, id, "", ds, date, date, "fetched", added, "官方原始行情已核對；無有效價量者保留缺口，不填零", "tpex_emerging_official")
	}
	label := "法人"
	if ds == "prices" {
		label = "行情"
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET message=$2,updated_at=now() WHERE id=$1", j.ID, "上市櫃官方"+label+"缺口交叉核對 · "+date)
	type reply struct {
		market string
		rows   []map[string]any
		err    error
	}
	responses := make(chan reply, 2)
	// Independent hosts, at most one request per host per item; the two-second
	// pacing above is shared with the worker's other official imports.
	for _, market := range []string{"twse", "tpex"} {
		go func(m string) {
			rows, e := provider.NewOfficial().Daily(ctx, m, date, ds == "institutions")
			responses <- reply{m, rows, e}
		}(market)
	}
	var firstErr error
	for range 2 {
		r := <-responses
		if r.err == nil {
			if ds == "prices" {
				_, r.err = w.saveOfficialPriceGaps(ctx, r.market, date, r.rows)
			} else {
				_, r.err = w.saveOfficialInstitutionGaps(ctx, r.market, date, r.rows)
			}
		}
		if r.err != nil && firstErr == nil {
			firstErr = r.err
		}
	}
	if firstErr != nil {
		if attempts >= 2 {
			return w.itemSourceResult(ctx, j, id, "", ds, date, date, "failed", 0, firstErr.Error(), "official_reconciliation")
		}
		w.S.DB.Exec(ctx, "UPDATE job_items SET state='pending' WHERE id=$1", id)
		return firstErr
	}
	var added int
	// Count persisted evidence since this job began, including a previous
	// successful market when the other host needed retrying.
	err = w.S.DB.QueryRow(ctx, `SELECT count(*) FROM raw_data r JOIN jobs j ON j.id=$1 WHERE r.source IN ('twse_official','tpex_official') AND r.dataset=$3 AND r.date=$2 AND r.fetched_at>=j.created_at`, j.ID, date, ds).Scan(&added)
	if err != nil {
		return err
	}
	msg := fmt.Sprintf("官方已交叉核對；保存 %d 筆%s證據，無有效數值者保留缺口", added, label)
	return w.itemSourceResult(ctx, j, id, "", ds, date, date, "fetched", added, msg, "official_reconciliation")
}
