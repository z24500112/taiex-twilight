package jobs

import (
	"context"
	"time"
)

// Dividends asked stock by stock (user, 2026-12-29). A backtest runs only when
// every stock of it was asked for its dividends through the last day, an empty
// answer included: the nightly read of the whole market by date does not count,
// as asking a stock found events that read had missed. Nobody asked the last
// days of all stocks, so a run over the market ended at its check, after its
// screening; an administrator's own page asked for them then, a member's and an
// AI's could not.
const (
	dividendCoveragePurpose = "dividend-coverage"
	// A company announces a dividend at least twelve business days before its
	// record date, the date these records carry: what is asked this many days
	// ahead is already known, and a run on the evening of the next trading
	// days finds them asked.
	dividendCoverageAhead = 10
	// A stock is asked again once this many days or fewer are left of it, which
	// spreads the market over a week's nights.
	dividendCoverageLeft = 4
)

// scheduleDividendCoverage queues one request for each listed stock and fund
// whose dividends were not asked for the days to come, between 22:00 and 08:00,
// once a night: after the evening's releases, before the next session.
func (w *Worker) scheduleDividendCoverage(ctx context.Context, now time.Time) error {
	night := now.Add(-8 * time.Hour).Format(time.DateOnly)
	if now.Hour() >= 8 && now.Hour() < 22 || w.dividendNight == night {
		return nil
	}
	_, err := w.S.DB.Exec(ctx, `INSERT INTO jobs(kind,params,message)
 SELECT 'datasets',jsonb_build_object('purpose',$1::text,'start',(d.latest-30)::text,'end',(d.latest+$2::int)::text,
  'datasets',jsonb_build_array('TaiwanStockDividend'),'symbols',jsonb_agg(i.symbol ORDER BY i.symbol)),'股利事件逐檔查詢'
 FROM (SELECT max(date) latest FROM prices) d JOIN instruments i ON i.kind IN ('stock','etf') AND (i.delisted_on IS NULL OR i.delisted_on>d.latest)
 WHERE EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date BETWEEN d.latest-30 AND d.latest AND (i.kind='etf' OR p.market IN ('twse','tpex')))
  AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=i.symbol AND c.dataset='TaiwanStockDividend' AND c.start_date<=d.latest AND c.end_date>d.latest+$3::int AND c.status IN ('fetched','no_data'))
  AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.params->>'purpose'=$1::text AND (j.state IN ('queued','running','waiting','paused') OR j.created_at>$4::timestamptz-interval '20 hours'))
 GROUP BY d.latest`, dividendCoveragePurpose, dividendCoverageAhead, dividendCoverageLeft, now)
	if err == nil {
		w.dividendNight = night
	}
	return err
}
