package store

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
)

// FeedAttempt persists outages independently of process-local retry timers.
// A successful response must contain fresh observations before closing one.
func (s *Store) FeedAttempt(ctx context.Context, feed, reason string, retry *time.Time, fresh bool, now time.Time) error {
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `INSERT INTO intraday_feed_state(feed) VALUES($1) ON CONFLICT DO NOTHING`, feed); e != nil {
		return e
	}
	var last, start *time.Time
	var oldReason string
	if e = tx.QueryRow(ctx, `SELECT last_success_at,outage_start,reason FROM intraday_feed_state WHERE feed=$1 FOR UPDATE`, feed).Scan(&last, &start, &oldReason); e != nil {
		return e
	}
	if fresh {
		if start != nil {
			if _, e = tx.Exec(ctx, `INSERT INTO intraday_outages(feed,started_at,recovered_at,reason) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, feed, *start, now, oldReason); e != nil {
				return e
			}
		}
		_, e = tx.Exec(ctx, `UPDATE intraday_feed_state SET last_success_at=$2,outage_start=NULL,reason='',next_retry=NULL,updated_at=$2 WHERE feed=$1`, feed, now)
	} else {
		if start == nil {
			v := now
			if last != nil {
				v = *last
			}
			start = &v
		}
		_, e = tx.Exec(ctx, `UPDATE intraday_feed_state SET outage_start=$2,reason=$3,next_retry=$4,updated_at=$5 WHERE feed=$1`, feed, start, reason, retry, now)
	}
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}

// DiscoverRecoveryGaps uses saved observations, so restart and pre-upgrade gaps
// are recovered too. No public read endpoint invokes this function.
func (s *Store) DiscoverRecoveryGaps(ctx context.Context, now time.Time) error {
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	var locked bool
	if e = tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(7712358,hashtext(current_schema()))`).Scan(&locked); e != nil || !locked {
		return e
	}
	_, e = tx.Exec(ctx, `WITH targets AS (
 SELECT DISTINCT w.symbol FROM watchlists w JOIN users u ON u.id=w.user_id WHERE u.role='admin' AND u.status='active'
 UNION SELECT symbol FROM intraday_interest WHERE date >= ($1 AT TIME ZONE 'Asia/Taipei')::date-90
 ), observations AS (
 SELECT 'market'::text kind,'market'::text venue,product symbol,contract,session,trading_date,start_time AS observed_at,
 lag(start_time) OVER(PARTITION BY product,contract,session,trading_date ORDER BY start_time) previous
 FROM market_bars WHERE resolution='1' AND source_kind='sampled' AND trading_date>=($1 AT TIME ZONE 'Asia/Taipei')::date-7
 UNION ALL
 SELECT 'stock',i.market,m.symbol,'',session,date,minute,lag(minute) OVER(PARTITION BY m.symbol,session,date ORDER BY minute)
 FROM sampled_minutes m JOIN targets t ON t.symbol=m.symbol JOIN instruments i ON i.symbol=m.symbol AND i.kind IN ('stock','etf')
 WHERE date>=($1 AT TIME ZONE 'Asia/Taipei')::date-7
 ), gaps AS (
 SELECT *,previous+interval '1 minute' gap_start,observed_at gap_end FROM observations
 WHERE observed_at>previous+interval '1 minute'
 AND NOT(kind='stock' AND venue IN ('twse','tpex') AND (previous AT TIME ZONE 'Asia/Taipei')::time>=time '13:25' AND (observed_at AT TIME ZONE 'Asia/Taipei')::time<=time '13:33')
 ), slices AS (
 SELECT g.*,greatest(gap_start,d) a,least(gap_end,d+interval '1 day') b,(d AT TIME ZONE 'Asia/Taipei')::date qdate
 FROM gaps g CROSS JOIN LATERAL generate_series(date_trunc('day',gap_start AT TIME ZONE 'Asia/Taipei') AT TIME ZONE 'Asia/Taipei',gap_end-interval '1 microsecond',interval '1 day') d
 ), prepared AS (
 SELECT *,CASE WHEN kind='stock' THEN 'TaiwanStockKBar' WHEN symbol='TAIEX' THEN 'taiex_minute' WHEN symbol='TPEX' THEN 'tpex_minute' ELSE 'future_minute' END ds,
 ((CASE WHEN symbol='TX' AND session='night' THEN greatest(qdate,trading_date) ELSE qdate END)+CASE WHEN symbol='TX' THEN time '16:40' WHEN symbol='TPEX' THEN time '17:40' ELSE time '16:00' END) AT TIME ZONE 'Asia/Taipei' due
 FROM slices WHERE b>a
 ) INSERT INTO intraday_recovery(kind,symbol,contract,session,trading_date,query_date,dataset,gap_start,gap_end,due_at)
 SELECT kind,symbol,contract,session,trading_date,qdate,ds,a,b,due FROM prepared
 ON CONFLICT(kind,symbol,contract,session,trading_date,gap_start) DO UPDATE SET gap_end=greatest(intraday_recovery.gap_end,excluded.gap_end)
 WHERE excluded.gap_end>intraday_recovery.gap_end`, now)
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}

// Re-evaluate resolved ranges too: withdrawn or revised evidence reopens them.
// A successful response or day marker alone never proves a sparse range complete.
func (s *Store) RefreshRecoveries(ctx context.Context, now time.Time) error {
	return s.refreshRecoveries(ctx, now, nil)
}

// RefreshRecentRecoveries re-evaluates the open ranges and those of the last
// three days. Every resolved range is kept, so checking all of them each minute
// takes longer every week; an occasional RefreshRecoveries covers the older ones.
func (s *Store) RefreshRecentRecoveries(ctx context.Context, now time.Time) error {
	since := now.In(TaipeiNow().Location()).AddDate(0, 0, -3).Format("2006-01-02")
	return s.refreshRecoveries(ctx, now, &since)
}

func (s *Store) refreshRecoveries(ctx context.Context, now time.Time, since *string) error {
	_, e := s.DB.Exec(ctx, `WITH coverage AS (
 SELECT r.id,NOT EXISTS(SELECT 1 FROM generate_series(r.gap_start,r.gap_end-interval '1 minute',interval '1 minute') t WHERE
 CASE WHEN r.kind='market' THEN NOT EXISTS(SELECT 1 FROM market_bars b WHERE b.product=r.symbol AND b.contract=r.contract AND b.resolution='1' AND b.source_kind='official' AND b.start_time=t AND b.session=r.session AND b.trading_date=r.trading_date)
 ELSE NOT EXISTS(SELECT 1 FROM official_minutes b WHERE b.symbol=r.symbol AND b.date=r.trading_date AND b.minute=t AND b.session=r.session) END) covered
	 FROM intraday_recovery r WHERE $2::date IS NULL OR r.trading_date>=$2 OR r.state NOT IN ('complete','no_trades')
	 ), sessions AS MATERIALIZED (
 SELECT k.*,coalesce(CASE WHEN k.symbol='TX' THEN tx_tick_volume_matches(k.contract,k.trading_date,k.session,k.query_date) END,
 market_session_volume_verified(k.symbol,k.contract,k.trading_date,k.session)) verified FROM
 (SELECT DISTINCT r.symbol,r.contract,r.trading_date,r.session,r.query_date FROM intraday_recovery r JOIN coverage c USING(id)
 WHERE r.kind='market' AND NOT c.covered)k
 ), assessed AS (
	 SELECT r.id,CASE WHEN c.covered THEN 'complete'
	 -- No daily volume at all, or prices of 0 while only odd lots traded: no
	 -- minute of the regular session traded.
	 WHEN r.kind='stock' AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=r.symbol AND p.date=r.trading_date AND (p.volume=0 OR p.close<=0)) THEN 'no_trades'
	 WHEN CASE WHEN r.kind='stock' THEN stock_gap_volume_verified(r.symbol,r.trading_date,r.session,r.gap_end)
	 ELSE s.verified END THEN 'no_trades'
	 ELSE CASE WHEN r.due_at>$1 THEN 'waiting_publication' ELSE 'source_missing' END END state
	 FROM intraday_recovery r JOIN coverage c USING(id) LEFT JOIN sessions s USING(symbol,contract,trading_date,session,query_date)
	 ) UPDATE intraday_recovery r SET state=a.state,
	 reason=CASE a.state WHEN 'complete' THEN '正式分鐘資料已補齊'
	 WHEN 'no_trades' THEN '同交易時段累積成交量已核對；空白分鐘無成交，不補造 K 棒'
	 WHEN 'waiting_publication' THEN '等待所屬交易日正式分鐘資料發布' ELSE '來源資料尚待核對，保留缺口' END,
	 recovered_at=CASE WHEN a.state IN ('complete','no_trades') THEN COALESCE(r.recovered_at,$1) END,
	 checked_at=$1,updated_at=$1 FROM assessed a WHERE r.id=a.id AND
	 (a.state IN ('complete','no_trades') OR r.state IN ('complete','no_trades')) AND r.state IS DISTINCT FROM a.state`, now, since)
	if e != nil {
		return e
	}
	_, e = s.DB.Exec(ctx, `UPDATE intraday_recovery r SET state=CASE WHEN j.state='paused' THEN 'paused' WHEN r.due_at>$1 THEN 'waiting_publication' WHEN i.state='running' THEN 'recovering' WHEN i.state='pending' AND i.retry_kind='source_missing' AND i.attempts>=3 THEN 'source_missing' WHEN i.state='pending' AND i.next_run>$1 THEN 'waiting_retry' WHEN i.state='pending' THEN 'queued' ELSE 'source_missing' END,
 reason=CASE WHEN j.state='paused' THEN '管理者已暫停補抓' WHEN r.due_at>$1 THEN '等待正式分鐘資料發布後核對' WHEN i.state='running' THEN '正式分鐘資料補抓中' WHEN i.state='pending' THEN COALESCE(NULLIF(i.message,''),'等待補抓') ELSE '來源仍缺資料，等待後續修訂核對' END,checked_at=$1,updated_at=$1
 FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE r.job_id=j.id AND i.symbol=r.symbol AND i.dataset=r.dataset AND r.query_date BETWEEN i.start_date AND i.end_date AND r.state NOT IN ('complete','no_trades')`, now)
	if e != nil {
		return e
	}
	return s.reconcileRecoveryJobs(ctx, now)
}

type RecoveryTarget struct{ Kind, Symbol, Dataset, Date string }

func (s *Store) RecoveryTargets(ctx context.Context, kind string, now time.Time) ([]RecoveryTarget, error) {
	// A gap already linked to a job still in progress needs nothing until that
	// job ends; this keeps a whole-market audit from re-reading thousands of
	// gaps every minute.
	rows, e := s.DB.Query(ctx, `SELECT DISTINCT kind,symbol,dataset,query_date::text FROM intraday_recovery r WHERE kind=$1 AND due_at<=$2 AND state NOT IN ('complete','no_trades','paused')
 AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=r.job_id AND j.state IN ('queued','waiting','running','needs_input'))
 ORDER BY query_date DESC,symbol`, kind, now)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []RecoveryTarget{}
	for rows.Next() {
		var r RecoveryTarget
		if e = rows.Scan(&r.Kind, &r.Symbol, &r.Dataset, &r.Date); e != nil {
			return nil, e
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Reuse an exact recovery job across days and restarts. A failed revision check
// is rearmed on that item, keeping attempts/history and respecting pauses.
func (s *Store) RecoveryJob(ctx context.Context, t RecoveryTarget, now time.Time) (int64, error) {
	tx, e := s.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, RecoveryKey(t, now)); e != nil {
		return 0, e
	}
	var id int64
	var state string
	e = tx.QueryRow(ctx, `SELECT j.id,j.state FROM jobs j WHERE (EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND i.symbol=$1 AND i.dataset=$2 AND $3::date BETWEEN i.start_date AND i.end_date)
 OR ($4='stock' AND NOT COALESCE((j.checkpoint->>'prepared')::boolean,false) AND j.params->'symbols' ? $1 AND j.params->'datasets' ? $2 AND $3::text BETWEEN j.params->>'start' AND j.params->>'end'))
 AND j.kind=CASE WHEN $4='market' THEN 'market_data' ELSE 'datasets' END
 AND (j.params->>'purpose' IS DISTINCT FROM 'future_minute' OR NOT EXISTS(
 SELECT 1 FROM intraday_recovery r WHERE r.kind=$4 AND r.symbol=$1 AND r.dataset=$2 AND r.query_date=$3::date
 AND r.trading_date>(j.params->>'end')::date AND r.due_at<=$5 AND r.state NOT IN ('complete','no_trades','paused')))
 AND (j.state IN ('queued','waiting','running','paused','needs_input') OR j.updated_at>=date_trunc('day',$5::timestamptz)
 OR j.params->>'purpose' LIKE 'intraday-recovery%')
 ORDER BY (j.state='paused') DESC,(j.state IN ('queued','waiting','running','needs_input')) DESC,j.id DESC LIMIT 1 FOR UPDATE`, t.Symbol, t.Dataset, t.Date, t.Kind, now).Scan(&id, &state)
	if e == pgx.ErrNoRows {
		return 0, nil
	}
	if e != nil {
		return 0, e
	}
	if state == "completed" || state == "completed_with_errors" {
		// Only automatic recovery jobs may be rearmed here. Other completed jobs
		// remain immutable; a future recovery request receives its own stable key.
		var recovery bool
		tx.QueryRow(ctx, `SELECT params->>'purpose' LIKE 'intraday-recovery%' FROM jobs WHERE id=$1`, id).Scan(&recovery)
		if recovery {
			_, e = tx.Exec(ctx, `UPDATE job_items SET state='pending',retry_kind='source_missing',lease_until=NULL,execution_id=NULL,
 next_run=GREATEST($2::timestamptz,COALESCE(finished_at,$2)+CASE WHEN attempts>=6 THEN interval '7 days' WHEN attempts>=3 THEN interval '1 day' ELSE interval '30 minutes' END),
 message='來源資料尚待核對，沿用原工作等待修訂' WHERE job_id=$1 AND symbol=$3 AND dataset=$4 AND $5::date BETWEEN start_date AND end_date
 AND EXISTS(SELECT 1 FROM intraday_recovery r WHERE r.kind=$6 AND r.symbol=$3 AND r.dataset=$4 AND r.query_date=$5 AND r.state NOT IN ('complete','no_trades','paused')
 AND (r.kind<>'stock' OR NOT stock_gap_volume_verified(r.symbol,r.trading_date,r.session,r.gap_end)))`, id, now, t.Symbol, t.Dataset, t.Date, t.Kind)
			if e != nil {
				return 0, e
			}
			_, e = tx.Exec(ctx, `UPDATE jobs SET state='waiting',resolved_at=NULL,resolution='',next_run=(SELECT min(next_run) FROM job_items WHERE job_id=$1 AND state='pending'),
 done=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state NOT IN ('pending','running')),failed=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state='failed'),
 message='來源資料尚待核對，已保留進度與重試紀錄',updated_at=$2 WHERE id=$1 AND EXISTS(SELECT 1 FROM job_items WHERE job_id=$1 AND state='pending')`, id, now)
			if e != nil {
				return 0, e
			}
		}
	}
	return id, tx.Commit(ctx)
}
func (s *Store) LinkRecovery(ctx context.Context, t RecoveryTarget, id int64, now time.Time) error {
	_, e := s.DB.Exec(ctx, `UPDATE intraday_recovery SET job_id=$1,state='queued',updated_at=now() WHERE kind=$2 AND symbol=$3 AND dataset=$4 AND query_date=$5 AND due_at<=$6 AND state NOT IN ('complete','no_trades','paused') AND job_id IS DISTINCT FROM $1`, id, t.Kind, t.Symbol, t.Dataset, t.Date, now)
	return e
}
func (s *Store) Recoveries(ctx context.Context, kind, symbol, contract, start, end string, admin bool) ([]map[string]any, error) {
	return s.JSON(ctx, `SELECT jsonb_build_object('id',r.id,'symbol',symbol,'contract',contract,'session',session,'trading_date',trading_date,'start',gap_start,'end',gap_end,'missing_minutes',extract(epoch FROM(gap_end-gap_start))/60,'state',r.state,'reason',r.reason,'due_at',due_at,'next_retry',CASE WHEN r.state IN ('complete','no_trades','paused','recovering') THEN NULL ELSE greatest(due_at,COALESCE((SELECT min(next_run) FROM job_items WHERE job_id=r.job_id AND symbol=r.symbol AND dataset=r.dataset AND r.query_date BETWEEN start_date AND end_date AND state='pending'),due_at)) END,'recovered_at',recovered_at,'version',r.updated_at,'job_id',CASE WHEN $7 THEN job_id ELSE NULL END)
 FROM intraday_recovery r WHERE kind=$1 AND symbol=$2 AND ($3 IN ('','NEAR') OR contract=$3) AND trading_date BETWEEN $4::date AND $5::date AND ($6='all' OR session=$6) ORDER BY gap_start,contract`, kind, symbol, contract, start, end, "all", admin)
}
func RecoveryKey(t RecoveryTarget, now time.Time) string {
	return fmt.Sprintf("intraday-recovery:%s:%s:%s:%s", t.Kind, t.Symbol, t.Dataset, t.Date)
}

// Keep the original failure/report available, but stop counting resolved or
// superseded attempts as current incidents. Revisions can revoke resolution.
func (s *Store) reconcileRecoveryJobs(ctx context.Context, now time.Time) error {
	// A later official revision may prove a waiting item complete without an
	// additional request. Never touch a claimed item or override a user's pause.
	_, e := s.DB.Exec(ctx, `WITH fixed AS (
 UPDATE job_items i SET state=CASE WHEN j.kind='market_data' THEN 'completed' ELSE 'fetched' END,
 retry_kind='',message='正式分鐘與同交易範圍成交量已核對，缺口已解除',finished_at=$1
 FROM jobs j WHERE i.job_id=j.id AND j.state IN ('waiting','queued') AND i.state='pending' AND i.retry_kind='source_missing'
 AND EXISTS(SELECT 1 FROM intraday_recovery r WHERE r.symbol=i.symbol AND r.dataset=i.dataset AND r.query_date BETWEEN i.start_date AND i.end_date)
 AND NOT EXISTS(SELECT 1 FROM intraday_recovery r WHERE r.symbol=i.symbol AND r.dataset=i.dataset AND r.query_date BETWEEN i.start_date AND i.end_date AND r.state NOT IN ('complete','no_trades'))
 -- Market imports also audit the whole near-contract session, not only recorded outages.
 AND (j.kind<>'market_data' OR EXISTS(SELECT 1 FROM market_completeness c WHERE c.product=i.symbol AND c.dataset=i.dataset AND c.query_date=i.start_date AND c.state='complete'))
 RETURNING i.job_id,i.id
 ) UPDATE jobs j SET state='queued',next_run=$1,updated_at=$1,
 done=(SELECT count(*) FROM job_items i WHERE i.job_id=j.id AND (i.state NOT IN ('pending','running') OR i.id IN(SELECT id FROM fixed)))
 WHERE j.state IN ('queued','waiting') AND j.id IN(SELECT job_id FROM fixed)`, now)
	if e != nil {
		return e
	}
	_, e = s.DB.Exec(ctx, `WITH decisions AS (
 SELECT j.id,NOT EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND i.state IN ('failed','unavailable') AND
  (i.dataset NOT IN ('TaiwanStockKBar','future_minute','taiex_minute','tpex_minute') OR
   NOT EXISTS(SELECT 1 FROM intraday_recovery r WHERE r.symbol=i.symbol AND r.dataset=i.dataset AND r.query_date BETWEEN i.start_date AND i.end_date) OR
   EXISTS(SELECT 1 FROM intraday_recovery r WHERE r.symbol=i.symbol AND r.dataset=i.dataset AND r.query_date BETWEEN i.start_date AND i.end_date
    AND r.state NOT IN ('complete','no_trades') AND (r.job_id IS NULL OR r.job_id=j.id)))) resolved
 FROM jobs j WHERE j.state='completed_with_errors' AND j.kind IN ('datasets','market_data')
 AND EXISTS(SELECT 1 FROM job_items i WHERE i.job_id=j.id AND i.dataset IN ('TaiwanStockKBar','future_minute','taiex_minute','tpex_minute'))
 ) UPDATE jobs j SET resolved_at=CASE WHEN d.resolved THEN COALESCE(j.resolved_at,$1) END,
 resolution=CASE WHEN d.resolved THEN '缺口已依正式資料核對，或已由同一缺口的持續補抓工作接續；原失敗紀錄保留' ELSE '' END
 FROM decisions d WHERE j.id=d.id AND ((j.resolved_at IS NOT NULL) IS DISTINCT FROM d.resolved)`, now)
	if e != nil {
		return e
	}
	return s.ResolveSourceFailures(ctx)
}
