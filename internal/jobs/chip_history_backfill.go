package jobs

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

const chipHistoryPurpose = "chip-history"

func isChipBackfill(p string) bool {
	return p == chipHistoryPurpose || p == "chip-history-core" || p == "chip-market-daily" || p == "chip-repair"
}

// Queue month-sized resumable jobs, newest first, over all observed instruments.
// No current listing/watchlist filter: transferred and delisted history survives.
func QueueChipHistory(ctx context.Context, s *store.Store, start, end string) ([]int64, error) {
	a, e := time.Parse("2006-01-02", start)
	if e != nil {
		return nil, e
	}
	b, e := time.Parse("2006-01-02", end)
	if e != nil || a.After(b) {
		return nil, fmt.Errorf("籌碼歷史日期區間不正確")
	}
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712349)`); e != nil {
		return nil, e
	}
	ids := []int64{}
	for to := b; !to.Before(a); {
		from := time.Date(to.Year(), to.Month(), 1, 0, 0, 0, 0, time.UTC)
		if from.Before(a) {
			from = a
		}
		for _, purpose := range []string{"chip-history-core", chipHistoryPurpose} {
			p := Params{Purpose: purpose, Start: from.Format("2006-01-02"), End: to.Format("2006-01-02"), Datasets: []string{"TaiwanStockInstitutionalInvestorsBuySell", "TaiwanStockBrokerDailyConcentration"}}
			if purpose == chipHistoryPurpose {
				p.Datasets = []string{"TaiwanStockTradingDailyReport"}
			}
			var id int64
			e = tx.QueryRow(ctx, `SELECT id FROM jobs WHERE kind='datasets' AND params=$1 ORDER BY id LIMIT 1`, marshal(p)).Scan(&id)
			if e == pgx.ErrNoRows {
				e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,message) VALUES('datasets',$1,'全市場五年籌碼補缺：待盤點當月缺漏') RETURNING id`, marshal(p)).Scan(&id)
			}
			if e != nil {
				return nil, e
			}
			ids = append(ids, id)
		}
		to = from.AddDate(0, 0, -1)
	}
	return ids, tx.Commit(ctx)
}

func (w *Worker) prepareChipHistory(ctx context.Context, j job) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	// Actual price sessions encode instrument lifetime and market transfers. A
	// missing price is still a separate backtest gap, never an invented zero day.
	if j.Params.Purpose != "chip-history-core" {
		_, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1,p.symbol,'TaiwanStockTradingDailyReport',p.date,p.date
 FROM prices p JOIN instruments i USING(symbol)
 WHERE p.date BETWEEN $2 AND $3 AND i.kind IN ('stock','etf')
 AND NOT EXISTS(SELECT 1 FROM broker_branch_days d WHERE d.symbol=p.symbol AND d.date=p.date)
 AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=p.symbol AND c.dataset='TaiwanStockTradingDailyReport' AND c.start_date=p.date AND c.end_date=p.date AND (c.status IN ('unavailable','source_missing','partial') OR (c.status IN ('no_data','no_trades') AND p.volume=0 AND p.amount=0) OR (c.source='fubon_tick_verified' AND c.status='fetched')) AND c.checked_at>p.date+interval '7 days')
 ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End)
		if e != nil {
			return e
		}
	}
	// Range endpoints fetch one symbol/month. Saves below touch only absent data.
	for _, pair := range []struct{ dataset, predicate string }{
		{"TaiwanStockInstitutionalInvestorsBuySell", `NOT EXISTS(SELECT 1 FROM institutional x WHERE x.symbol=p.symbol AND x.date=p.date AND x.foreign_buy IS NOT NULL AND x.foreign_sell IS NOT NULL AND x.trust_buy IS NOT NULL AND x.trust_sell IS NOT NULL)`},
		{"TaiwanStockBrokerDailyConcentration", `NOT EXISTS(SELECT 1 FROM effective_broker_daily x WHERE x.symbol=p.symbol AND x.date=p.date)`},
	} {
		if j.Params.Purpose == chipHistoryPurpose {
			break
		}
		if _, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date)
 SELECT $1,p.symbol,$4,min(p.date),max(p.date) FROM prices p JOIN instruments i USING(symbol)
 WHERE p.date BETWEEN $2 AND $3 AND i.kind IN ('stock','etf') AND `+pair.predicate+`
 AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=p.symbol AND c.dataset=$4 AND c.start_date<=p.date AND c.end_date>=p.date AND c.status IN ('no_data','unavailable') AND c.checked_at>p.date+interval '7 days')
 GROUP BY p.symbol ON CONFLICT DO NOTHING`, j.ID, j.Params.Start, j.Params.End, pair.dataset); e != nil {
			return e
		}
	}
	if e = reusePostcloseItems(ctx, tx, j); e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE jobs SET checkpoint='{"prepared":true}',state='queued',total=(SELECT count(*) FROM job_items WHERE job_id=$1),message='全市場籌碼補缺：依交易日續跑，保留來源缺漏' WHERE id=$1`, j.ID)
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}

func (w *Worker) chipHistoryCapacity(ctx context.Context) error {
	var size, limit int64
	e := w.S.DB.QueryRow(ctx, `SELECT pg_database_size(current_database()),COALESCE((SELECT (value#>>'{}')::bigint FROM settings WHERE key='chip-history-max-db-bytes'),322122547200)`).Scan(&size, &limit)
	if e != nil {
		return e
	}
	if size >= limit {
		return &provider.Error{Kind: "capacity", Message: "五年籌碼補抓已達資料庫容量上限；保留進度，增加容量後自動續跑", RetryAfter: time.Hour}
	}
	return nil
}

// Enabled explicitly when the user requests market-wide historical maintenance.
func (w *Worker) scheduleChipMarket(ctx context.Context, now time.Time) error {
	var enabled bool
	if e := w.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT value='true'::jsonb FROM settings WHERE key='chip-history-enabled'),false)`).Scan(&enabled); e != nil || !enabled {
		return e
	}
	published := now
	if now.Hour() < 19 {
		published = now.AddDate(0, 0, -1)
	}
	// Newer daily jobs outrank the long historical queue. Calendar days that have
	// no prices yet are picked up on the next schedule pass.
	_, e := w.S.DB.Exec(ctx, `INSERT INTO jobs(kind,params,message)
 SELECT 'datasets',jsonb_build_object('purpose','chip-market-daily','start',(p.date-7)::text,'end',p.date::text,'datasets',jsonb_build_array('TaiwanStockInstitutionalInvestorsBuySell','TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport')),'全市場每日籌碼補缺'
 FROM (SELECT DISTINCT date FROM prices WHERE date BETWEEN least(COALESCE((SELECT max((params->>'end')::date)-7 FROM jobs WHERE params->>'purpose'='chip-market-daily'),$1::date-7),(SELECT min(day) FROM postclose_releases WHERE source='chips' AND dispatched_at IS NULL)) AND $1::date)p
 WHERE NOT EXISTS(SELECT 1 FROM jobs j WHERE j.params->>'purpose'='chip-market-daily' AND j.params->>'end'=p.date::text)`, published.Format("2006-01-02"))
	return e
}

func (w *Worker) saveMissingChipCore(ctx context.Context, d provider.Dataset, symbol string, rows []map[string]any) error {
	predicate := `NOT EXISTS(SELECT 1 FROM effective_broker_daily x WHERE x.symbol=p.symbol AND x.date=p.date)`
	if d.Core == "institutions" {
		predicate = `NOT EXISTS(SELECT 1 FROM institutional x WHERE x.symbol=p.symbol AND x.date=p.date AND x.foreign_buy IS NOT NULL AND x.foreign_sell IS NOT NULL AND x.trust_buy IS NOT NULL AND x.trust_sell IS NOT NULL)`
	}
	dates, e := w.S.DB.Query(ctx, `SELECT p.date::text FROM prices p WHERE p.symbol=$1 AND `+predicate, symbol)
	if e != nil {
		return e
	}
	missing := map[string]bool{}
	for dates.Next() {
		var date string
		if e = dates.Scan(&date); e != nil {
			dates.Close()
			return e
		}
		missing[date] = true
	}
	dates.Close()
	if e = dates.Err(); e != nil {
		return e
	}
	filtered := []map[string]any{}
	// A partial provider response must not erase an existing participant. Keep
	// that response as raw evidence, but replace canonical chips only when both
	// foreign and investment-trust buy/sell pairs are explicitly present.
	if d.Core == "institutions" {
		groups := map[string][]map[string]any{}
		for _, row := range rows {
			date := provider.S(row, "date")
			if missing[date] {
				groups[date] = append(groups[date], row)
			}
		}
		for date, group := range groups {
			foreign, trust := false, false
			for _, row := range group {
				if provider.I(row, "buy") == nil || provider.I(row, "sell") == nil {
					continue
				}
				switch provider.S(row, "name") {
				case "Foreign_Investor":
					foreign = true
				case "Investment_Trust":
					trust = true
				}
			}
			if !foreign || !trust {
				missing[date] = false
				tx, err := w.S.DB.Begin(ctx)
				if err != nil {
					return err
				}
				rev, err := w.S.Revision(ctx)
				if err == nil {
					err = store.Raw(ctx, tx, "finmind", "institutions", symbol, date, group, rev)
				}
				if err != nil {
					tx.Rollback(ctx)
					return err
				}
				if err = tx.Commit(ctx); err != nil {
					return err
				}
			}
		}
	}
	for _, row := range rows {
		if missing[provider.S(row, "date")] {
			filtered = append(filtered, row)
		}
	}
	return w.saveDataset(ctx, symbol, d.Core, filtered)
}
