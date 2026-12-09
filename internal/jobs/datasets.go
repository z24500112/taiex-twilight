package jobs

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
	"sort"
	"time"
	"twstock/internal/provider"
	"twstock/internal/quality"
	"twstock/internal/realtime"
	"twstock/internal/store"
)

func QueueDatasets(ctx context.Context, s *store.Store, p Params, uid *int64) (int64, error) {
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	if uid != nil {
		var allowed bool
		if e = tx.QueryRow(ctx, "SELECT role='admin' AND status='active' FROM users WHERE id=$1 FOR SHARE", *uid).Scan(&allowed); e != nil {
			return 0, e
		}
		if !allowed {
			return 0, fmt.Errorf("資料補抓僅限啟用中的管理者")
		}
	}
	if _, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(7712304)"); e != nil {
		return 0, e
	}
	var id int64
	b := marshal(p)
	e = tx.QueryRow(ctx, `SELECT id FROM jobs WHERE kind='datasets' AND params=$1 AND state IN ('queued','running','waiting','needs_input') ORDER BY id LIMIT 1`, b).Scan(&id)
	if e == pgx.ErrNoRows {
		e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message) VALUES('datasets',$1,$2,'資料集補抓與分鐘校正') RETURNING id`, b, uid).Scan(&id)
	}
	if e != nil {
		return 0, e
	}
	return id, tx.Commit(ctx)
}
func (w *Worker) datasetStep(ctx context.Context, j job) error {
	if isChipBackfill(j.Params.Purpose) {
		if err := w.chipHistoryCapacity(ctx); err != nil {
			return err
		}
		if !j.Prepared {
			return w.prepareChipHistory(ctx, j)
		}
	}
	if !j.Prepared {
		return w.prepareDatasets(ctx, j)
	}
	return w.downloadBatch(ctx, j)
}

// InstitutionalHistoryPurpose marks the backfill of the institutional net
// buying before the five-year window (from 2012-05, the first day FinMind
// has), which the dealer holding estimate sums from: one request covers a
// stock's year instead of a quarter.
const InstitutionalHistoryPurpose = "institutional-history"

func (w *Worker) prepareDatasets(ctx context.Context, j job) error {
	if j.Params.Start == "" {
		j.Params.Start = store.TaipeiNow().AddDate(-5, 0, 0).Format("2006-01-02")
	}
	if j.Params.End == "" {
		j.Params.End = store.TaipeiNow().AddDate(0, 0, -1).Format("2006-01-02")
	}
	start, _ := time.Parse("2006-01-02", j.Params.Start)
	end, _ := time.Parse("2006-01-02", j.Params.End)
	if start.After(end) {
		return fmt.Errorf("日期區間不正確")
	}
	instruments, e := w.S.JSON(ctx, `SELECT jsonb_build_object('symbol',i.symbol,'kind',i.kind) FROM instruments i WHERE i.kind IN ('stock','etf') AND (delisted_on IS NULL OR delisted_on >= $1) ORDER BY EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=i.symbol) DESC,i.symbol`, j.Params.Start)
	if e != nil {
		return e
	}
	filter := map[string]bool{}
	for _, s := range j.Params.Symbols {
		filter[s] = true
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	dates, e := tx.Query(ctx, `SELECT DISTINCT date::text FROM calendar WHERE is_open AND date BETWEEN $1 AND $2 ORDER BY 1 DESC`, j.Params.Start, j.Params.End)
	if e != nil {
		return e
	}
	trading := []string{}
	for dates.Next() {
		var d string
		dates.Scan(&d)
		trading = append(trading, d)
	}
	dates.Close()
	// A session dataset has nothing on a day the market is closed: a range
	// with trading days gets no item for it. Unknown weekdays stay (see
	// minuteSessionClosed), and a request for closed days only keeps its
	// items, which end with the closure as the job's answer.
	closedDays := map[string]bool{}
	closed, e := tx.Query(ctx, `SELECT d::date::text FROM generate_series($1::date,$2::date,interval '1 day') d
 WHERE EXISTS(SELECT 1 FROM market_holidays WHERE date=d::date)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=d::date AND market='all' AND NOT is_open)
 OR (EXTRACT(ISODOW FROM d)>=6 AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=d::date AND is_open))`, j.Params.Start, j.Params.End)
	if e != nil {
		return e
	}
	for closed.Next() {
		var d string
		closed.Scan(&d)
		closedDays[d] = true
	}
	closed.Close()
	completeBranches := map[string]bool{}
	if j.Params.Purpose == "tracked-branches" && len(trading) > 5 {
		rows, err := tx.Query(ctx, "SELECT symbol,date::text FROM broker_branch_days WHERE date BETWEEN $1 AND $2", j.Params.Start, trading[5])
		if err != nil {
			return err
		}
		for rows.Next() {
			var symbol, date string
			if err = rows.Scan(&symbol, &date); err != nil {
				rows.Close()
				return err
			}
			completeBranches[symbol+":"+date] = true
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return err
		}
	}
	batch := &pgx.Batch{}
	var prepareErr error
	add := func(symbol, ds, a, b string) {
		if prepareErr != nil || (ds == "TaiwanStockTradingDailyReport" && completeBranches[symbol+":"+a]) {
			return
		}
		batch.Queue(`INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, j.ID, symbol, ds, a, b)
		if batch.Len() >= 1000 {
			prepareErr = tx.SendBatch(ctx, batch).Close()
			batch = &pgx.Batch{}
		}
	}
	for _, id := range j.Params.Datasets {
		d, ok := provider.Lookup(id)
		if !ok {
			continue
		}
		dsStart := historyPeriodStart(d, start)
		if d.Core == "broker" && j.Params.Purpose != "release-dataset" {
			dsStart = start.AddDate(0, 0, -120)
		}
		// Newly announced statements use a quarter-end date in the past. Daily
		// refresh must revisit recent reporting periods, not just recent days.
		if end.Sub(start) <= 10*24*time.Hour {
			if d.Frequency == "quarterly" {
				dsStart = end.AddDate(-1, 0, 0)
			}
			if d.Frequency == "monthly" {
				dsStart = end.AddDate(0, -3, 0)
			}
		}
		if d.Since != "" {
			t, _ := time.Parse("2006-01-02", d.Since)
			if t.After(dsStart) {
				dsStart = t
			}
		}
		if dsStart.After(end) {
			continue
		}
		if d.Global && d.Frequency == "master" {
			add("", id, j.Params.End, j.Params.End)
			continue
		}
		skipClosed := false
		if sessionDataset(d.ID) {
			for day := end; !day.Before(dsStart) && !skipClosed; day = day.AddDate(0, 0, -1) {
				skipClosed = !closedDays[day.Format("2006-01-02")]
			}
		}
		if (d.Batch && len(filter) == 0) || (d.Global && d.Frequency == "day") {
			batchDays := trading
			if d.Frequency != "daily" && d.Frequency != "day" {
				batchDays = []string{}
				for day := end; !day.Before(dsStart); day = day.AddDate(0, 0, -1) {
					if d.Frequency == "quarterly" && (day.Month()%3 != 0 || day.AddDate(0, 0, 1).Day() != 1) {
						continue
					}
					if d.ID == "TaiwanStockMonthPrice" && day.Day() != 1 {
						continue
					}
					if d.ID == "TaiwanStockWeekPrice" && day.Weekday() != time.Monday {
						continue
					}
					batchDays = append(batchDays, day.Format("2006-01-02"))
				}
			}
			for _, date := range batchDays {
				if date >= dsStart.Format("2006-01-02") {
					add("", id, date, date)
				}
			}
			continue
		}
		if d.Global {
			for to := end; !to.Before(dsStart); {
				from := to.AddDate(0, -3, 1)
				if from.Before(dsStart) {
					from = dsStart
				}
				if len(d.DataIDs) > 0 {
					for _, index := range d.DataIDs {
						add(index, id, from.Format("2006-01-02"), to.Format("2006-01-02"))
					}
				} else {
					add("", id, from.Format("2006-01-02"), to.Format("2006-01-02"))
				}
				to = from.AddDate(0, 0, -1)
			}
			continue
		}
		for _, r := range instruments {
			symbol, kind := provider.S(r, "symbol"), provider.S(r, "kind")
			if len(filter) > 0 && !filter[symbol] || !d.Applicable(kind) {
				continue
			}
			if d.ID == "TaiwanStockTradingDailyReport" {
				for _, date := range trading {
					if date >= dsStart.Format("2006-01-02") {
						add(symbol, id, date, date)
					}
				}
				continue
			}
			if d.Frequency == "day" {
				for day := end; !day.Before(dsStart); day = day.AddDate(0, 0, -1) {
					date := day.Format("2006-01-02")
					if skipClosed && closedDays[date] {
						continue
					}
					add(symbol, id, date, date)
				}
				continue
			}
			if d.Frequency == "event" {
				// An event dataset (dividend policies and results, disposition
				// and short-sale notices) has a few records a year: one request
				// covers a symbol's whole range, where quarterly windows would
				// spend a request on every empty quarter since 1990.
				add(symbol, id, dsStart.Format("2006-01-02"), end.Format("2006-01-02"))
				continue
			}
			months := 3
			if j.Params.Purpose == InstitutionalHistoryPurpose {
				months = 12
			}
			for to := end; !to.Before(dsStart); {
				from := to.AddDate(0, -months, 1)
				if from.Before(dsStart) {
					from = dsStart
				}
				add(symbol, id, from.Format("2006-01-02"), to.Format("2006-01-02"))
				to = from.AddDate(0, 0, -1)
			}
		}
	}
	if prepareErr != nil {
		return prepareErr
	}
	results := tx.SendBatch(ctx, batch)
	if e = results.Close(); e != nil {
		return e
	}
	if e = reusePostcloseItems(ctx, tx, j); e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE jobs SET params=$2,checkpoint='{"prepared":true}',state='queued',total=(SELECT count(*) FROM job_items WHERE job_id=$1),message='已建立資料集分批工作' WHERE id=$1 AND state='running'`, j.ID, marshal(j.Params))
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}
func (w *Worker) saveExtended(ctx context.Context, d provider.Dataset, symbol, queryDate string, rows []map[string]any) error {
	if d.ID == "TaiwanStockTradingDailyReport" {
		return w.saveBranchArchive(ctx, symbol, queryDate, rows)
	}
	if d.ID == "TaiwanStockDelisting" {
		if err := w.saveDelisting(ctx, rows, store.TaipeiNow().AddDate(-5, 0, 0).Format("2006-01-02")); err != nil {
			return err
		}
	}
	if len(rows) == 0 {
		return nil
	}
	groups := map[string][]map[string]any{}
	known := map[string]bool{}
	if !d.MarketWide {
		instruments, e := w.S.DB.Query(ctx, "SELECT symbol FROM instruments WHERE kind IN ('stock','etf')")
		if e != nil {
			return e
		}
		for instruments.Next() {
			var id string
			if e = instruments.Scan(&id); e != nil {
				instruments.Close()
				return e
			}
			known[id] = true
		}
		instruments.Close()
		if e = instruments.Err(); e != nil {
			return e
		}
	}
	for _, r := range rows {
		s := provider.S(r, "stock_id")
		if s == "" {
			s = symbol
		}
		if s != "" && !d.MarketWide && !known[s] {
			continue
		}
		date := provider.S(r, "date")
		// Directory dates can be legacy registration values, not trading dates.
		// Index directory snapshots by acquisition date; retain original fields.
		if d.Frequency == "master" && d.ID != "TaiwanStockDelisting" {
			date = queryDate
		}
		if len(date) > 10 {
			date = date[:10]
		}
		if _, e := time.Parse("2006-01-02", date); e != nil {
			if date != "" {
				return fmt.Errorf("來源含無效日期，未保存：%s", d.ID)
			}
			date = queryDate
		}
		// The grouping key is a JSON pair: symbols and dates cannot collide.
		key := string(marshal([]string{s, date}))
		groups[key] = append(groups[key], r)
	}
	for key, rs := range groups {
		var pair []string
		json.Unmarshal([]byte(key), &pair)
		s, date := pair[0], pair[1]
		if d.Core != "" && s != "" {
			var exists bool
			w.S.DB.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind IN ('stock','etf'))", s).Scan(&exists)
			if exists {
				if e := w.saveDataset(ctx, s, d.Core, rs); e != nil {
					return e
				}
			}
		}
		tx, e := w.S.DB.Begin(ctx)
		if e != nil {
			return e
		}
		rev := time.Now().UnixMicro()
		rawDataset, keyPrefix := d.ID, ""
		// A query for one branch is only a slice of this day's records. Keep
		// other branches and their raw provenance when refreshing that slice.
		if d.ID == "TaiwanStockTradingDailyReportSecIdAgg" {
			branch := provider.S(rs[0], "securities_trader_id")
			if branch == "" {
				tx.Rollback(ctx)
				return fmt.Errorf("分點歷史缺少分點代號")
			}
			rawDataset += ":" + branch
			keyPrefix = branch + ":"
			_, e = tx.Exec(ctx, "DELETE FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3 AND payload->>'securities_trader_id'=$4", d.ID, s, date, branch)
		} else {
			_, e = tx.Exec(ctx, "DELETE FROM dataset_records WHERE dataset=$1 AND symbol=$2 AND date=$3", d.ID, s, date)
		}
		if e != nil {
			tx.Rollback(ctx)
			return e
		}
		if e = store.Raw(ctx, tx, "finmind", rawDataset, s, date, rs, rev); e != nil {
			tx.Rollback(ctx)
			return e
		}
		batch := &pgx.Batch{}
		// Preserve duplicate rows, particularly simultaneous identical tick trades.
		for i, r := range rs {
			batch.Queue(`INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES($1,$2,$3,$4,$5,$6)`, d.ID, s, date, keyPrefix+fmt.Sprint(i), marshal(r), rev)
		}
		results := tx.SendBatch(ctx, batch)
		if e = results.Close(); e != nil {
			tx.Rollback(ctx)
			return e
		}
		if d.ID == "TaiwanStockTradingDailyReport" {
			if e = saveBranchDay(ctx, tx, s, date, rs, rev); e != nil {
				tx.Rollback(ctx)
				return e
			}
		}
		if d.ID == "TaiwanStockKBar" {
			market := "unknown"
			tx.QueryRow(ctx, `SELECT market FROM market_periods WHERE symbol=$1 AND from_date<=$2 AND (to_date IS NULL OR to_date>=$2) ORDER BY from_date DESC LIMIT 1`, s, date).Scan(&market)
			if market == "unknown" {
				tx.QueryRow(ctx, "SELECT market FROM instruments WHERE symbol=$1", s).Scan(&market)
			}
			bars := []realtime.Bar{}
			for _, r := range rs {
				if b, ok := realtime.OfficialBar(r, market, rev); ok {
					bars = append(bars, b)
				}
			}
			if len(bars) != len(rs) {
				tx.Rollback(ctx)
				return fmt.Errorf("官方分鐘資料含無效 OHLC 或時間，未覆蓋既有資料")
			}
			if _, e = tx.Exec(ctx, "DELETE FROM official_minutes WHERE symbol=$1 AND date=$2", s, date); e != nil {
				tx.Rollback(ctx)
				return e
			}
			b := &pgx.Batch{}
			for _, r := range bars {
				b.Queue(`INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, s, date, r.Start, r.Session, r.Open, r.High, r.Low, r.Close, r.Volume, rev)
			}
			if e = tx.SendBatch(ctx, b).Close(); e != nil {
				tx.Rollback(ctx)
				return e
			}
			if _, e = tx.Exec(ctx, `INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES($1,$2,$3,$4) ON CONFLICT(symbol,date) DO UPDATE SET row_count=excluded.row_count,revision=excluded.revision,fetched_at=now()`, s, date, len(bars), rev); e != nil {
				tx.Rollback(ctx)
				return e
			}
		}
		if e = tx.Commit(ctx); e != nil {
			return e
		}
		if d.ID == "TaiwanStockDelisting" || d.ID == "TaiwanStockSuspended" {
			for _, record := range rs {
				if e = quality.SaveFinMindEvent(ctx, w.S, d.ID, record); e != nil {
					return e
				}
			}
		}
	}
	if w.Redis != nil {
		w.Redis.Incr(ctx, "datasets:generation")
		if d.Core != "" {
			w.Redis.Incr(ctx, "query_generation")
		}
	}
	return nil
}
func (w *Worker) scheduleSponsor(ctx context.Context) {
	var enabled bool
	if w.S.DB.QueryRow(ctx, "SELECT enabled AND sponsor_verified FROM providers WHERE id='finmind'").Scan(&enabled) != nil || !enabled {
		return
	}
	now := store.TaipeiNow()
	date := now.Format("2006-01-02")
	published := now
	if now.Hour() < 16 {
		published = now.AddDate(0, 0, -1)
	}
	if err := w.scheduleMinuteCorrections(ctx, published.Format("2006-01-02")); err != nil {
		log.Printf("minute correction schedule: %v", err)
	}
	refresh := now
	if now.Hour() < 21 {
		refresh = now.AddDate(0, 0, -1)
	}
	from := refresh.AddDate(0, 0, -7)
	var previous string
	if w.S.DB.QueryRow(ctx, `SELECT COALESCE(max(substring(key from 15)),'') FROM settings WHERE key LIKE 'sponsor-daily:%'`).Scan(&previous) == nil && previous != "" {
		if t, err := time.Parse("2006-01-02", previous); err == nil && t.Before(from) {
			from = t.AddDate(0, 0, -7)
		}
	}
	ids := []string{}
	for _, d := range provider.Catalog {
		if !d.OnDemand && d.Core == "" {
			ids = append(ids, d.ID)
		}
	}
	w.scheduleDatasetOnce(ctx, "sponsor-daily:"+refresh.Format("2006-01-02"), Params{Start: from.Format("2006-01-02"), End: refresh.Format("2006-01-02"), Datasets: ids})
	if now.Hour() >= 23 {
		w.scheduleDatasetOnce(ctx, "sponsor-late:"+date, Params{Start: now.AddDate(0, 0, -7).Format("2006-01-02"), End: date, Datasets: []string{"TaiwanStockMarginMaintenance"}})
	}
}
func (w *Worker) scheduleDatasetOnce(ctx context.Context, key string, p Params) (int64, error) {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	result, e := tx.Exec(ctx, "INSERT INTO settings(key,value) VALUES($1,'{}') ON CONFLICT DO NOTHING", key)
	if e != nil {
		return 0, e
	}
	var id int64
	if result.RowsAffected() == 0 {
		// Older deduplication keys contain {} rather than the job ID.
		e = tx.QueryRow(ctx, `SELECT id FROM jobs WHERE kind='datasets' AND (id=(SELECT (value->>'job_id')::bigint FROM settings WHERE key=$1) OR params=$2::jsonb) ORDER BY id DESC LIMIT 1`, key, marshal(p)).Scan(&id)
	} else {
		e = tx.QueryRow(ctx, "INSERT INTO jobs(kind,params,message) VALUES('datasets',$1,'Sponsor 排程補抓／盤後校正') RETURNING id", marshal(p)).Scan(&id)
	}
	if e != nil {
		return 0, e
	}
	_, e = tx.Exec(ctx, `UPDATE settings SET value=jsonb_build_object('job_id',$2::bigint) WHERE key=$1 AND value->>'job_id' IS NULL`, key, id)
	if e != nil {
		return 0, e
	}
	return id, tx.Commit(ctx)
}
func DatasetJobKey(p Params) string {
	sort.Strings(p.Datasets)
	sum := sha256.Sum256(marshal(p))
	return hex.EncodeToString(sum[:])
}
