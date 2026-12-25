package pinenotify

import (
	"context"
	"time"

	"twstock/internal/store"
)

// Plan queues today's run of every notification that is due, and reports how
// many it queued. The latest trading day is the latest date with prices; a
// weekend's after-hours day has none and plans nothing.
//
// A notification is due once the day it waits for is complete: the import of
// the day's prices, or the whole after-hours day. Where no price schedule
// recorded the import, the after-hours day's end stands for it. The day must
// have completed after the notification was switched on, so switching one on
// in the evening does not mail a day that was already over; and the day's
// prices must cover at least four fifths of the previous day's stocks, so an
// import that has only begun is not taken for the day. A notification runs
// once for a trading day, and days that passed while the service was off are
// not made up.
//
// Scripts may request minute bars, so the day's intraday minutes must be
// settled too: the after-close audit of every stock has run with the day's
// prices (store.AuditStockSessions), and none of the gaps it found is still
// waiting for, queued for or in its minute download. A gap whose source
// came back empty is not waited for, nor is any gap after 22:00, so a source
// that never publishes cannot hold the notification back.
func Plan(ctx context.Context, s *store.Store) (int, error) {
	return PlanAt(ctx, s, time.Now())
}

// PlanAt is Plan at the given time.
func PlanAt(ctx context.Context, s *store.Store, now time.Time) (int, error) {
	tag, err := s.DB.Exec(ctx, `WITH day AS (SELECT max(date) AS d FROM prices),
		ready AS (SELECT day.d,
			(SELECT finished_at FROM dataset_schedule_runs WHERE dataset='TaiwanStockPrice' AND target_date=day.d
				AND state IN ('completed','completed_with_errors')) AS prices_at,
			(SELECT finished_at FROM postclose_days WHERE day=day.d) AS postclose_at,
			(SELECT count(*) FROM prices WHERE date=day.d) AS stocks,
			(SELECT count(*) FROM prices WHERE date=(SELECT max(date) FROM prices WHERE date<day.d)) AS before,
			$1::timestamptz>=(day.d+time '22:00') AT TIME ZONE 'Asia/Taipei'
			OR EXISTS(SELECT 1 FROM settings WHERE key='stock-session-audit:'||day.d::text AND COALESCE((value->>'priced')::boolean,false))
			AND NOT EXISTS(SELECT 1 FROM intraday_recovery g WHERE g.kind='stock' AND g.trading_date=day.d
				AND g.state IN ('waiting_publication','queued','recovering')) AS minutes_settled
			FROM day WHERE day.d IS NOT NULL)
		INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,name,source,bars,universe,markers,notify_all,send_mail,send_empty)
		SELECT r.id,r.user_id,ready.d,'schedule',r.name,r.source,r.bars,r.universe,r.markers,r.notify_all,true,r.send_empty
		FROM pine_notify_rules r JOIN users u ON u.id=r.user_id AND u.status='active' CROSS JOIN ready
		WHERE r.enabled AND r.armed_at IS NOT NULL AND ready.stocks*5 >= ready.before*4 AND ready.minutes_settled
			AND CASE r.trigger_mode WHEN 'prices' THEN coalesce(ready.prices_at,ready.postclose_at) ELSE ready.postclose_at END > r.armed_at
		ON CONFLICT (rule_id,trading_date) WHERE origin='schedule' DO NOTHING`, now)
	return int(tag.RowsAffected()), err
}

// Prune drops the runs older than two months with their stocks: a run keeps
// every stock's texts, which is much to keep for long.
func Prune(ctx context.Context, s *store.Store) error {
	_, err := s.DB.Exec(ctx, `DELETE FROM pine_notify_runs WHERE created_at < now() - interval '60 days' AND state NOT IN ('queued','running')`)
	if err != nil {
		return err
	}
	// What scripts share is of use for the days people still look at.
	_, err = s.DB.Exec(ctx, `DELETE FROM pine_text_results WHERE at < now() - interval '30 days'`)
	return err
}
