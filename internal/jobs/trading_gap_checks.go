package jobs

import (
	"context"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/quality"
	"twstock/internal/store"
)

func tradingDataset(ds string) bool {
	switch ds {
	case "TaiwanStockPrice", "TaiwanStockInstitutionalInvestorsBuySell", "TaiwanStockBrokerDailyConcentration", branchReport:
		return true
	}
	return false
}

type tradingGapMonth struct {
	Symbol, Market string
	Month          time.Time
	Days           []time.Time
}

// The download lane has a single owner. Network checks run independently of
// dispatch, share the exchanges' rate limits, and never create another job.
func (w *Worker) runTradingGapChecks(ctx context.Context) {
	for ctx.Err() == nil {
		if err := w.checkTradingGaps(ctx, quality.CheckTradingNotices); err != nil && ctx.Err() == nil {
			log.Printf("trading gap check: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Minute):
		}
	}
}

func (w *Worker) checkTradingGaps(ctx context.Context, lookup func(context.Context, *store.Store, string, string, time.Time, time.Time, []time.Time) error) error {
	rows, err := w.S.DB.Query(ctx, `WITH missing AS MATERIALIZED (
 SELECT i.symbol,inst.market,date_trunc('month',i.end_date)::date AS month,max(i.end_date) AS newest,array_agg(DISTINCT i.end_date ORDER BY i.end_date) AS days
 FROM job_items i JOIN jobs j ON j.id=i.job_id JOIN instruments inst ON inst.symbol=i.symbol
 WHERE i.state='pending' AND i.retry_kind IN ('publication','source_missing') AND i.attempts>=2
 AND (i.start_date=i.end_date OR i.retry_kind='publication') AND j.state IN ('queued','waiting','running')
 AND i.dataset IN ('TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport','TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell')
 AND inst.market IN ('twse','tpex','emerging') AND NOT EXISTS(SELECT 1 FROM jobs root WHERE root.id=j.pipeline_id AND root.state='paused')
 AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date=i.end_date AND (p.volume>0 OR p.amount>0))
 AND NOT EXISTS(SELECT 1 FROM broker_daily b WHERE b.symbol=i.symbol AND b.date=i.end_date AND (b.top_buy>0 OR b.top_sell>0))
 AND NOT EXISTS(SELECT 1 FROM broker_branch_days b WHERE b.symbol=i.symbol AND b.date=i.end_date AND b.row_count>0)
 AND NOT EXISTS(SELECT 1 FROM trading_gap_absence(i.dataset,i.symbol,i.end_date))
 GROUP BY 1,2,3)
 SELECT m.symbol,m.market,m.month,m.days FROM missing m LEFT JOIN trading_gap_checks c USING(symbol,market,month)
 WHERE c.next_check IS NULL OR c.next_check<=now()
 ORDER BY c.checked_at NULLS FIRST,m.newest DESC,m.symbol LIMIT 8`)
	if err != nil {
		return err
	}
	months, err := pgx.CollectRows(rows, pgx.RowToStructByPos[tradingGapMonth])
	if err != nil {
		return err
	}
	for _, m := range months {
		now := store.TaipeiNow()
		checkCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
		checkErr := lookup(checkCtx, w.S, m.Market, m.Symbol, m.Month, now, m.Days)
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		delay := 24 * time.Hour
		detail := ""
		if checkErr != nil {
			delay = time.Hour
			detail = checkErr.Error()
			log.Printf("trading notices %s %s: %v", m.Market, m.Symbol, checkErr)
		}
		_, err = w.S.DB.Exec(ctx, `INSERT INTO trading_gap_checks(symbol,market,month,next_check,error) VALUES($1,$2,$3,now()+$4*interval '1 second',$5)
 ON CONFLICT(symbol,market,month) DO UPDATE SET checked_at=now(),next_check=excluded.next_check,error=excluded.error`, m.Symbol, m.Market, m.Month, delay.Seconds(), detail)
		if err != nil {
			return err
		}
	}
	// Reuse local proof before the child's next API deadline, including after a restart.
	if len(months) > 0 {
		if err = w.reconcileBrokerAbsences(ctx); err != nil {
			return err
		}
	}
	return w.explainTradingGaps(ctx)
}

func (w *Worker) explainTradingGaps(ctx context.Context) error {
	_, err := w.S.DB.Exec(ctx, `WITH diagnosed AS (
 SELECT i.id,CASE
 WHEN p.volume>0 OR p.amount>0 OR b.top_buy>0 OR b.top_sell>0 OR bd.row_count>0 THEN '當日已有成交紀錄，來源仍缺目標日資料，將接續補抓'
 WHEN c.error<>'' THEN '官方公告查核尚未完成（'||c.error||'），保留缺口續查'
 WHEN c.checked_at IS NOT NULL AND i.end_date<inst.delisted_on AND EXISTS(SELECT 1 FROM instrument_events ev
 WHERE ev.symbol=i.symbol AND ev.kind='suspension' AND ev.start_date<=i.end_date) THEN '下市前已有停牌紀錄，仍缺目標日佐證，保留缺口續查'
 WHEN c.checked_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM trading_gap_absence(i.dataset,i.symbol,i.end_date)) THEN '已核對掛牌、交易日曆與官方公告，尚無可證實的停牌或無成交紀錄，保留缺口續查'
 END reason FROM job_items i JOIN jobs j ON j.id=i.job_id JOIN instruments inst ON inst.symbol=i.symbol
 LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=i.end_date LEFT JOIN broker_daily b ON b.symbol=i.symbol AND b.date=i.end_date
 LEFT JOIN broker_branch_days bd ON bd.symbol=i.symbol AND bd.date=i.end_date
 LEFT JOIN trading_gap_checks c ON c.symbol=i.symbol AND c.market=inst.market AND c.month=date_trunc('month',i.end_date)::date
 WHERE i.state='pending' AND i.retry_kind='publication' AND i.attempts>=2 AND j.state IN ('waiting','queued','running')
 AND j.params->>'purpose' IN ('release-dataset','release-repair')
 AND NOT EXISTS(SELECT 1 FROM jobs root WHERE root.id=j.pipeline_id AND root.state='paused')
 AND i.dataset IN ('TaiwanStockBrokerDailyConcentration','TaiwanStockTradingDailyReport','TaiwanStockPrice','TaiwanStockInstitutionalInvestorsBuySell')
 ) UPDATE job_items i SET message=d.reason FROM diagnosed d WHERE i.id=d.id AND i.state='pending'
 AND i.retry_kind='publication' AND d.reason IS NOT NULL AND i.message IS DISTINCT FROM d.reason`)
	return err
}
