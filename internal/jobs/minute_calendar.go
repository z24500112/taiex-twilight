package jobs

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

const closedMinuteMessage = "休市日，無分鐘行情；依交易日曆略過本次下載與重試"
const closedOfficialMessage = "休市日，交易所沒有當日行情可補缺或核對；依交易日曆略過"
const closedTickMessage = "休市日，無逐筆成交；依交易日曆略過本次下載與重試"
const idleSessionMessage = "當日成交量為零，沒有分鐘行情與逐筆成交；依日行情略過本次下載"
const oddLotSessionMessage = "當日只有零股成交，沒有整股分鐘行情與逐筆成交；依日行情略過本次下載"

// sessionDataset reports a per-stock dataset that exists only on trading
// days: the official minute bars and the tick tape. News and the other
// per-day datasets keep every calendar day.
func sessionDataset(id string) bool {
	return id == "TaiwanStockKBar" || id == "TaiwanStockPriceTick"
}

// An absent weekday is unknown, not evidence of a holiday. Explicit open
// sessions take precedence over the usual weekend rule (historical Saturdays).
// Official closures remain authoritative even if older open rows still exist.
func (w *Worker) minuteSessionClosed(ctx context.Context, date string) (bool, error) {
	var closed bool
	err := w.S.DB.QueryRow(ctx, `SELECT
 EXISTS(SELECT 1 FROM market_holidays WHERE date=$1::date)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND market='all' AND NOT is_open)
 OR (EXTRACT(ISODOW FROM $1::date)>=6 AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND is_open))`, date).Scan(&closed)
	return closed, err
}

func (w *Worker) scheduleMinuteCorrections(ctx context.Context, published string) error {
	// Recovery uses the same lane and target scope as ordinary minute correction.
	now := store.TaipeiNow()
	targets, err := w.S.RecoveryTargets(ctx, "stock", now)
	if err != nil {
		return err
	}
	// Gaps without a job: one stock gets its own urgent job as before. The
	// whole-market audit can find thousands on a day the hourly limit cut the
	// session, so they share one job per day, behind the daily imports.
	unscheduled := map[[2]string][]store.RecoveryTarget{}
	for _, t := range targets {
		id, err := w.S.RecoveryJob(ctx, t, now)
		if err != nil {
			return err
		}
		if id == 0 {
			unscheduled[[2]string{t.Date, t.Dataset}] = append(unscheduled[[2]string{t.Date, t.Dataset}], t)
			continue
		}
		if err = w.S.LinkRecovery(ctx, t, id, now); err != nil {
			return err
		}
	}
	for scope, group := range unscheduled {
		key, p := store.RecoveryKey(group[0], now), Params{Purpose: "intraday-recovery", Start: scope[0], End: scope[0], Symbols: []string{group[0].Symbol}, Datasets: []string{scope[1]}}
		if len(group) > 1 {
			symbols := make([]string, len(group))
			for i, t := range group {
				symbols[i] = t.Symbol
			}
			sort.Strings(symbols)
			sum := sha256.Sum256([]byte(strings.Join(symbols, ",")))
			key = "intraday-recovery-audit:" + scope[1] + ":" + scope[0] + ":" + hex.EncodeToString(sum[:8])
			p.Purpose, p.Symbols = "intraday-recovery-audit", symbols
		}
		id, err := w.scheduleDatasetOnce(ctx, key, p)
		if err != nil {
			return err
		}
		for _, t := range group {
			if err = w.S.LinkRecovery(ctx, t, id, now); err != nil {
				return err
			}
		}
	}
	// Resume missed trading sessions after downtime, including viewed days.
	rows, err := w.S.JSON(ctx, `SELECT jsonb_build_object('symbol',x.symbol,'date',x.date::text) FROM (
 SELECT w.symbol,c.date FROM watchlists w JOIN users u ON u.id=w.user_id AND u.role='admin' AND u.status='active' CROSS JOIN (SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $1::date-10 AND $1 ORDER BY date DESC LIMIT 5) c
 UNION SELECT w.symbol,r.day FROM watchlists w JOIN users u ON u.id=w.user_id AND u.role='admin' AND u.status='active' CROSS JOIN postclose_releases r JOIN postclose_days d USING(day) WHERE r.source='minute' AND d.finished_at IS NULL AND r.day<=$1 AND r.dispatched_at IS NULL
 UNION SELECT symbol,date FROM intraday_interest WHERE date<=$1
 ) x WHERE EXISTS(SELECT 1 FROM instruments i WHERE i.symbol=x.symbol AND i.kind IN ('stock','etf')) AND NOT EXISTS(SELECT 1 FROM official_minute_days d WHERE d.symbol=x.symbol AND d.date=x.date) ORDER BY x.date DESC,x.symbol`, published)
	if err != nil {
		return err
	}
	closedDates := map[string]bool{}
	for _, row := range rows {
		symbol, day := provider.S(row, "symbol"), provider.S(row, "date")
		closed, known := closedDates[day]
		if !known {
			closed, err = w.minuteSessionClosed(ctx, day)
			if err != nil {
				return err
			}
			closedDates[day] = closed
		}
		if !closed {
			id, err := w.S.RecoveryJob(ctx, store.RecoveryTarget{Kind: "stock", Symbol: symbol, Dataset: "TaiwanStockKBar", Date: day}, now)
			if err != nil {
				return err
			}
			if id == 0 {
				id, err = w.scheduleDatasetOnce(ctx, "correct:"+day+":"+symbol, Params{Purpose: "minute-correction", Start: day, End: day, Symbols: []string{symbol}, Datasets: []string{"TaiwanStockKBar"}})
				if err != nil {
					return err
				}
			}
			if err := w.linkPostcloseMinute(ctx, day, symbol, id); err != nil {
				return err
			}
		}
	}
	// Aggregate automatic per-stock corrections without expanding their scope.
	_, err = w.S.DB.Exec(ctx, `INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,job_id,state,started_at,finished_at,next_retry)
 SELECT 'TaiwanStockKBar',(params->>'end')::date,((params->>'end')::date+time '16:00') AT TIME ZONE 'Asia/Taipei',min(id),
 CASE WHEN bool_or(state='needs_input') THEN 'needs_input' WHEN bool_or(state='paused') THEN 'paused' WHEN bool_or(state='running') THEN 'running' WHEN bool_or(state='waiting') THEN 'waiting' WHEN bool_or(state='queued') THEN 'queued' WHEN bool_or(state='completed_with_errors') THEN 'completed_with_errors' ELSE 'completed' END,
 min(started_at),CASE WHEN bool_and(state IN ('completed','completed_with_errors')) THEN max(updated_at) END,min(next_run) FILTER(WHERE state IN ('waiting','queued'))
 FROM jobs WHERE kind='datasets' AND params->'datasets'='["TaiwanStockKBar"]' AND params->>'end'<=$1 AND params->>'end'>=($1::date-10)::text AND (params->>'purpose'='minute-correction' OR message='Sponsor 排程補抓／盤後校正') GROUP BY params->>'end'
 ON CONFLICT(dataset,target_date) DO UPDATE SET state=excluded.state,started_at=excluded.started_at,finished_at=excluded.finished_at,next_retry=excluded.next_retry,checked_at=now()`, published)
	if err != nil {
		return err
	}
	// A day that has left the ten above takes its job's end.
	_, err = w.S.DB.Exec(ctx, `UPDATE dataset_schedule_runs r SET state=j.state,started_at=COALESCE(r.started_at,j.started_at),finished_at=j.updated_at,next_retry=NULL,checked_at=now() FROM jobs j
 WHERE r.dataset='TaiwanStockKBar' AND r.state IN ('queued','running','waiting') AND r.target_date<$1::date-10 AND j.id=r.job_id AND j.state IN ('completed','completed_with_errors')`, published)
	return err
}

// scheduleMinuteHistory asks for the official minute K the day's corrections
// leave out: those take the stocks watched, looked at or with a gap, some 400
// of 2,300, while a condition on 盤中價 needs every stock's of every day. One
// job a day, once its daily prices are in and the evening's full-market script
// run is over; it gives way to the daily imports (downloadBatch). The days of
// the last three weeks without such a job are made up for.
func (w *Worker) scheduleMinuteHistory(ctx context.Context, now time.Time) error {
	if now.Hour() < 19 {
		return nil
	}
	_, err := w.S.DB.Exec(ctx, `WITH days AS MATERIALIZED (SELECT DISTINCT c.date FROM calendar c WHERE c.is_open AND c.date BETWEEN $1::date-21 AND $1::date
  AND EXISTS(SELECT 1 FROM dataset_schedule_runs r WHERE r.dataset='TaiwanStockPrice' AND r.target_date=c.date AND r.state IN ('completed','completed_with_errors'))
  AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.kind='datasets' AND j.params->>'purpose'='minute-history' AND c.date BETWEEN (j.params->>'start')::date AND (j.params->>'end')::date))
 INSERT INTO jobs(kind,params,message)
 SELECT 'datasets',jsonb_build_object('start',d.date::text,'end',d.date::text,'market','','profile','','purpose','minute-history','rule_id',0,'datasets',jsonb_build_array('TaiwanStockKBar'),'symbols',g.symbols),
  '分鐘 K 補洞：'||d.date||' 全市場官方分鐘 K'
 FROM days d CROSS JOIN LATERAL (SELECT jsonb_agg(p.symbol ORDER BY p.symbol) symbols FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind IN ('stock','etf')
  WHERE p.date=d.date AND p.market IN ('twse','tpex') AND p.volume>0 AND p.close>0
  AND NOT EXISTS(SELECT 1 FROM official_minute_days m WHERE m.symbol=p.symbol AND m.date=p.date AND m.row_count>0)) g
 WHERE g.symbols IS NOT NULL ORDER BY d.date DESC`, now.Format(time.DateOnly))
	return err
}

func (w *Worker) linkPostcloseMinute(ctx context.Context, day, symbol string, jobID int64) error {
	_, err := w.S.DB.Exec(ctx, `INSERT INTO postclose_shared_items(day,source,dataset,job_id,symbol,item_dataset,item_day)
 SELECT day,'minute','TaiwanStockKBar',$2,$3,'TaiwanStockKBar',day FROM postclose_days WHERE day=$1 AND finished_at IS NULL
 ON CONFLICT DO NOTHING`, day, jobID, symbol)
	return err
}
