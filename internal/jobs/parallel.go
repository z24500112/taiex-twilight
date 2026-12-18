package jobs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
	"strings"
	"sync"
	"time"
	"twstock/internal/provider"
	"twstock/internal/store"
)

type downloadItem struct {
	ID                                 int64
	Symbol, Dataset, Start, End, Token string
	Attempts                           int
	RetryKind                          string
}

func (w *Worker) parallelism() int {
	if w.Concurrency < 1 {
		return 4
	}
	return min(8, w.Concurrency)
}
func (w *Worker) claimItem(ctx context.Context, j job) (downloadItem, error) {
	return w.claimItemAt(ctx, j, time.Now())
}
func (w *Worker) claimItemAt(ctx context.Context, j job, at time.Time) (downloadItem, error) {
	var it downloadItem
	token := make([]byte, 16)
	if _, e := rand.Read(token); e != nil {
		return it, e
	}
	it.Token = hex.EncodeToString(token)
	// Prefer exact shared items, then fill unused slots from this parent's ready work.
	const available = `SELECT i.id FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE i.job_id=$1 AND j.state='running' AND
 ((i.state='pending' AND i.next_run<=$3) OR (i.state='running' AND i.lease_until<$3))`
	order := `i.end_date DESC,i.id`
	if j.Grouped {
		order = `i.next_run,i.id`
	}
	ordered := ` ORDER BY ` + order + ` FOR UPDATE OF i SKIP LOCKED LIMIT 1`
	e := w.S.DB.QueryRow(ctx, store.PostcloseClaimCTE("$3")+`, picked AS (
 SELECT COALESCE((`+available+` AND i.id IN (SELECT item_id FROM grants WHERE job_id=$1 AND item_id>0)`+ordered+`),
 (`+available+ordered+`)) AS id)
 UPDATE job_items i SET state='running',execution_id=$2,lease_until=now()+interval '3 minutes',
 started_at=now(),finished_at=NULL,attempts=attempts+1 FROM picked WHERE i.id=picked.id
 RETURNING i.id,i.symbol,i.dataset,i.start_date::text,i.end_date::text,i.attempts,i.retry_kind`, j.ID, it.Token, at).Scan(&it.ID, &it.Symbol, &it.Dataset, &it.Start, &it.End, &it.Attempts, &it.RetryKind)
	return it, e
}

// minuteArchivePurpose backfills the official minute K before 2026,
// month by month, newest first, once the chip history and the 2026 minute K
// are done (intraday-fields-v1: 盤中價 on past dates and in backtests).
const minuteArchivePurpose = "minute-archive"

func (w *Worker) downloadBatch(ctx context.Context, j job) error {
	if j.Params.Purpose == minuteArchivePurpose {
		// The minute K before 2026 goes after the chip history and the 2026
		// minute K (user, 2026-12-16: 「先補完籌碼歷史」).
		var wait bool
		if e := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose' IN ('chip-history','minute-history') AND state IN ('queued','running','waiting'))`).Scan(&wait); e != nil {
			return e
		}
		if wait {
			_, e := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '10 minutes',message='等待籌碼歷史與 2026 分鐘 K 回補完成後，再補 2025 年以前分鐘 K',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID)
			return e
		}
	}
	if j.Params.Purpose == "minute-history" || j.Params.Purpose == minuteArchivePurpose {
		// The minute lane shares the FinMind budget with the download lane: the
		// long history waits while another lane's daily work is ready to run.
		var busy bool
		if e := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM jobs WHERE id<>$1 AND state IN ('queued','running') AND (next_run IS NULL OR next_run<=now())
 AND kind NOT IN ('recalculate','quality_audit','mops-income','mops-conferences','mops-insiders','sitca-holdings','mops-function','backtest','screening')
 AND NOT COALESCE(kind='datasets' AND params->'datasets'='["TaiwanStockKBar"]'::jsonb,false) AND `+claimClass+`<=2)`, j.ID).Scan(&busy); e != nil {
			return e
		}
		if busy {
			_, e := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '2 minutes',message='讓出來源額度給每日匯入，稍後續抓分鐘歷史',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID)
			return e
		}
	}
	if j.Params.Purpose == chipHistoryPurpose {
		// The 2026 minute history goes before the old chip history (user,
		// 2026-12-09): a chip-history range older than a month waits while a
		// minute-history job is ready to run. Recent ranges are not held back.
		var yield bool
		if e := w.S.DB.QueryRow(ctx, `SELECT NULLIF($1,'')::date<CURRENT_DATE-30 AND EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='minute-history'
 AND (state IN ('queued','running') OR state='waiting' AND (next_run IS NULL OR next_run<=now())))`, j.Params.End).Scan(&yield); e != nil {
			return e
		}
		if yield {
			_, e := w.S.DB.Exec(ctx, `UPDATE jobs SET state='waiting',next_run=now()+interval '2 minutes',message='讓出來源額度給 2026 分鐘歷史回補，稍後續抓籌碼歷史',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID)
			return e
		}
	}
	n := w.parallelism()
	w.S.DB.Exec(ctx, `UPDATE jobs SET parallelism=$2,started_at=COALESCE(started_at,now()),lease_until=now()+interval '5 minutes' WHERE id=$1`, j.ID, n)
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for k := 0; k < n; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			it, e := w.claimItem(ctx, j)
			if e == pgx.ErrNoRows {
				return
			}
			if e == nil {
				e = w.downloadItem(ctx, j, it)
			}
			if e != nil {
				errs <- e
			}
		}()
	}
	wg.Wait()
	close(errs)
	var first error
	for e := range errs {
		if first == nil {
			first = e
		}
		var pe *provider.Error
		if errors.As(e, &pe) && (pe.Kind == "auth" || pe.Kind == "disabled" || pe.Kind == "profile_required") {
			first = e
			break
		}
	}
	if first != nil {
		return first
	}
	return w.settleItems(ctx, j)
}
func (w *Worker) settleItems(ctx context.Context, j job) error {
	var pending int
	var next *time.Time
	if e := w.S.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE state IN ('pending','running')),min(CASE WHEN state='pending' THEN next_run ELSE lease_until END) FILTER(WHERE state IN ('pending','running')) FROM job_items WHERE job_id=$1`, j.ID).Scan(&pending, &next); e != nil {
		return e
	}
	if pending == 0 {
		return w.finish(ctx, j)
	}
	state := "queued"
	msg := "並行下載中"
	if j.Kind == "recalculate" {
		msg = "正在分批發布計算結果"
	}
	if j.Kind == "quality_audit" {
		msg = "分批查核已更新的標的"
	}
	if next != nil && next.After(time.Now()) {
		state = "waiting"
		msg = "部分項目等待重試，已保存其他項目進度"
		if j.Params.Purpose == "release-repair" {
			msg = "集中回補等待下個子項到期，已保存其他缺口進度"
		}
	}
	_, e := w.S.DB.Exec(ctx, `UPDATE jobs SET state=$2,next_run=COALESCE($3,now()),message=$4,lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID, state, next, msg)
	return e
}
func (w *Worker) retryItem(ctx context.Context, it downloadItem, e error) error {
	delay := time.Minute
	if it.Attempts >= 2 {
		delay = 5 * time.Minute
	}
	var pe *provider.Error
	if errors.As(e, &pe) && pe.RetryAfter > 0 {
		delay = pe.RetryAfter
	}
	_, err := w.S.DB.Exec(ctx, `UPDATE job_items SET state='pending',lease_until=NULL,execution_id=NULL,next_run=now()+$3*interval '1 second',message=$4 WHERE id=$1 AND execution_id=$2 AND state='running'`, it.ID, it.Token, delay.Seconds(), e.Error())
	return err
}
func (w *Worker) deferSourceItem(ctx context.Context, it downloadItem, message string) error {
	_, err := w.S.DB.Exec(ctx, `WITH picked AS MATERIALIZED (
 SELECT i.id,claim_postclose_gap(i,CASE WHEN j.params->>'purpose' IN ('release-dataset','release-repair') THEN i.end_date ELSE i.start_date END) owner
 FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE i.id=$1 AND i.execution_id=$2 AND i.state='running' FOR UPDATE OF i
 ), changed AS (UPDATE job_items i SET state=CASE WHEN p.owner THEN 'pending' ELSE 'superseded' END,
 retry_kind=CASE WHEN p.owner THEN 'source_missing' ELSE '' END,
 message=CASE WHEN p.owner THEN $3 ELSE '同一缺口已由既有項目接續' END,
 next_run=now()+$4*interval '1 second',finished_at=CASE WHEN NOT p.owner THEN now() END,lease_until=NULL,execution_id=NULL
 FROM picked p WHERE i.id=p.id RETURNING i.*),
 history AS (INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count)
 SELECT job_id,id,attempts,state,message,row_count FROM changed)
 UPDATE jobs j SET done=done+1 FROM changed c WHERE c.job_id=j.id AND c.state='superseded'`, it.ID, it.Token, message, store.MissingDataRetry(it.Attempts).Seconds())
	return err
}
func (w *Worker) downloadItem(ctx context.Context, j job, it downloadItem) error {
	var rows []map[string]any
	// A first range request still collects corrections for earlier sessions.
	if tradingDataset(it.Dataset) &&
		(it.Start == it.End || (releaseDownload(j.Params.Purpose) && it.RetryKind == "publication")) {
		var state, message string
		err := w.S.DB.QueryRow(ctx, `SELECT state,message FROM trading_gap_absence($1,$2,$3)`, it.Dataset, it.Symbol, it.End).Scan(&state, &message)
		if err == nil {
			return w.completeDownload(ctx, j, it, state, nil, message, 0, nil)
		}
		if err != pgx.ErrNoRows {
			return err
		}
	}
	d, extended := provider.Lookup(it.Dataset)
	if extended && d.ID == "TaiwanStockTradingDailyReport" {
		var reused bool
		err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM broker_branch_days b WHERE b.symbol=$1 AND b.date=$2 AND ($4 OR b.fetched_at>=(SELECT created_at FROM jobs WHERE id=$3)))`, it.Symbol, it.Start, j.ID, isChipBackfill(j.Params.Purpose)).Scan(&reused)
		if err != nil {
			return err
		}
		if reused {
			cached, err := w.S.BranchRaw(ctx, it.Symbol, it.Start)
			if err != nil {
				return err
			}
			return w.completeDownload(ctx, j, it, "fetched", cached, "共用已驗證完整分點資料", 0, nil)
		}
	}

	if j.Kind == "datasets" && !extended {
		return w.completeDownload(ctx, j, it, "failed", nil, "資料集不在允許清單", 0, nil)
	}
	if extended && sessionDataset(d.ID) && it.Start == it.End {
		closed, e := w.minuteSessionClosed(ctx, it.Start)
		if e != nil {
			return e
		}
		if closed {
			message := closedMinuteMessage
			if d.ID == "TaiwanStockPriceTick" {
				message = closedTickMessage
			}
			return w.completeDownload(ctx, j, it, "no_data", nil, message, 0, nil)
		}
		// The exchange's daily row says no regular-session trade happened that
		// day: zero volume, or prices of 0 while only odd lots traded (research's
		// untraded day). Neither day has a minute bar or a regular tape
		// (2026-12-18: 12844 K-bar requests for such days, none with a row), so
		// asking would only spend three attempts (RefreshRecoveries closes gaps
		// on the same rule).
		var idle string
		e = w.S.DB.QueryRow(ctx, `SELECT CASE WHEN volume=0 THEN $3 ELSE $4 END FROM prices
 WHERE symbol=$1 AND date=$2::date AND (volume=0 OR close<=0)`, it.Symbol, it.Start, idleSessionMessage, oddLotSessionMessage).Scan(&idle)
		if e == nil {
			return w.completeDownload(ctx, j, it, "no_data", nil, idle, 0, nil)
		}
		if e != pgx.ErrNoRows {
			return e
		}
	}
	c, _, e := w.client(ctx)
	start := time.Now()
	if e == nil {
		e = w.waitProvider(ctx)
	}
	if e == nil {
		var active bool
		e = w.S.DB.QueryRow(ctx, `SELECT j.state='running' AND i.execution_id=$2 AND i.lease_until>now() FROM jobs j JOIN job_items i ON i.job_id=j.id WHERE i.id=$1`, it.ID, it.Token).Scan(&active)
		if e == nil && !active {
			w.retryItem(ctx, it, fmt.Errorf("工作已暫停"))
			return nil
		}
	}
	if e == nil {
		if extended {
			rows, e = c.Dataset(ctx, d, it.Symbol, it.Start, it.End, j.Params.Broker)
		} else {
			rows, e = c.Fetch(ctx, datasetNames[it.Dataset], it.Symbol, it.Start, it.End)
		}
	}
	ms := time.Since(start).Milliseconds()
	if extended {
		status := "verified"
		if e != nil {
			status = "error"
			var pe *provider.Error
			if errors.As(e, &pe) {
				status = pe.Kind
			}
		}
		_, _ = w.S.DB.Exec(ctx, `UPDATE providers SET capabilities=jsonb_set(capabilities,ARRAY[$1],jsonb_build_object('status',$2::text,'tested_at',now(),'rows',$3::integer),true) WHERE id='finmind'`, d.ID, status, len(rows))
	}

	if e != nil {
		var pe *provider.Error
		if errors.As(e, &pe) {
			if pe.Kind == "quota" {
				provider.BlockBudget(ctx, w.S, pe.RetryAfter)
			}
			if pe.Kind == "subscription" || pe.Kind == "parameters" {
				return w.completeDownload(ctx, j, it, "unavailable", nil, pe.Message, ms, nil)
			}
			if pe.QuotaWait() || pe.Kind == "auth" || pe.Kind == "disabled" || pe.Kind == "profile_required" {
				w.S.DB.Exec(ctx, `UPDATE job_items SET attempts=GREATEST(attempts-1,0) WHERE id=$1 AND execution_id=$2`, it.ID, it.Token)
				w.retryItem(ctx, it, e)
				return e
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if it.Attempts >= 3 && (releaseDownload(j.Params.Purpose) || it.Dataset == branchReport || it.RetryKind == "source_missing" || it.RetryKind == "publication") {
			return w.deferSourceItem(ctx, it, "來源暫時無法取得，已排定回補")
		}
		if it.Attempts >= 3 {
			return w.completeDownload(ctx, j, it, "failed", nil, "來源請求失敗，已達本輪重試次數", ms, nil)
		}
		return w.retryItem(ctx, it, e)
	}
	if extended && d.ID == "TaiwanStockKBar" && len(rows) == 0 && it.Attempts < 3 {
		return w.retryItem(ctx, it, &provider.Error{Kind: "not_published", Message: "官方分鐘資料尚未發布或無成交，稍後核對", RetryAfter: time.Duration(30*it.Attempts) * time.Minute})
	}
	if extended && d.ID == branchReport && len(rows) == 0 {
		return w.missingBranch(ctx, j, it, c, ms)
	}
	var ticks store.MinuteTicks
	if it.Dataset == "TaiwanStockKBar" && it.Start == it.End && it.RetryKind == "source_missing" && len(rows) > 0 {
		ticks, e = w.stockRetryTicks(ctx, c, it)
		if e != nil {
			// An optional tape failure cannot invalidate the successful K-bar reply.
			var pe *provider.Error
			if errors.As(e, &pe) && pe.Kind == "quota" {
				provider.BlockBudget(ctx, w.S, pe.RetryAfter)
			}
			log.Printf("stock minute tick evidence %s %s: %v", it.Symbol, it.Start, e)
		}
	}
	status, msg := "fetched", "來源資料已保存；實際完整性仍依交易日期與適用範圍核對"
	if len(rows) == 0 {
		status = "no_data"
		msg = "來源未回傳資料；保留缺口，不填零"
	}
	// A range response containing only older sessions does not publish today's core.
	notPublished := len(rows) == 0
	if extended && d.Core != "" {
		hasEnd := false
		for _, r := range rows {
			if provider.S(r, "date") == it.End {
				hasEnd = true
				break
			}
		}
		notPublished = !hasEnd
	}
	if releaseDownload(j.Params.Purpose) && notPublished && (d.Core != "" || d.Frequency == "daily" || d.Frequency == "day") {
		status = "pending"
		msg = "目標日期尚未發布，已排定回補"
	}
	save := func() error {
		if isChipBackfill(j.Params.Purpose) && d.Core != "" {
			return w.saveMissingChipCore(ctx, d, it.Symbol, rows)
		}
		if extended {
			return w.saveExtended(ctx, d, it.Symbol, it.End, rows)
		}
		return w.saveDataset(ctx, it.Symbol, it.Dataset, rows)
	}
	var evidence func(pgx.Tx) error
	if len(ticks) > 0 {
		evidence = func(tx pgx.Tx) error { return store.SaveMinuteTicks(ctx, tx, it.Symbol, it.Start, ticks) }
	}
	e = w.completeDownloadWithEvidence(ctx, j, it, status, rows, msg, ms, save, evidence)
	if e != nil && ctx.Err() == nil {
		if it.Attempts >= 3 && (releaseDownload(j.Params.Purpose) || it.RetryKind == "source_missing" || it.Dataset == branchReport) {
			log.Printf("saving deferred item %d: %v", it.ID, e)
			return w.deferSourceItem(ctx, it, "本次資料保存失敗，稍後重新核對")
		}
		if it.Attempts >= 3 {
			return w.completeDownload(ctx, j, it, "failed", nil, "資料保存失敗，保留前次資料", ms, nil)
		}
		return w.retryItem(ctx, it, e)
	}
	if e == nil && it.Dataset == "TaiwanStockKBar" && it.Start == it.End && len(rows) > 0 {
		// The saved file's quiet minutes need the exchange tape unless the
		// snapshots certify them; a failure is left to runMinuteEvidence.
		if _, err := w.checkMinuteEvidence(ctx, c, it.Symbol, it.Start); err != nil {
			w.minuteEvidenceFailed(ctx, it.Symbol, it.Start, err)
		}
	}
	return e
}

// Fence the save with the item row lock. Reclamation uses SKIP LOCKED, so a
// lease cannot be stolen during writes. Validate ownership before any save.
// Canonical saves are idempotent; a crash between data and checkpoint retries safely.
func (w *Worker) completeDownload(ctx context.Context, j job, it downloadItem, status string, rows []map[string]any, msg string, fetchMS int64, save func() error) error {
	return w.completeDownloadWithEvidence(ctx, j, it, status, rows, msg, fetchMS, save, nil)
}

func (w *Worker) completeDownloadWithEvidence(ctx context.Context, j job, it downloadItem, status string, rows []map[string]any, msg string, fetchMS int64, save func() error, evidence func(pgx.Tx) error) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	var id int64
	e = tx.QueryRow(ctx, `SELECT id FROM job_items WHERE id=$1 AND execution_id=$2 AND state='running' AND lease_until>now() FOR UPDATE`, it.ID, it.Token).Scan(&id)
	if e == pgx.ErrNoRows {
		return nil
	}
	if e != nil {
		return e
	}
	start := time.Now()
	if save != nil {
		if e = save(); e != nil {
			return e
		}
	}
	if evidence != nil {
		if e = evidence(tx); e != nil {
			return e
		}
	}
	coverageStatus := status
	retryKind := ""
	if status == "pending" && releaseDownload(j.Params.Purpose) {
		retryKind = "publication"
	}
	if it.Dataset == branchReport && (status == "source_missing" || status == "partial") {
		status, retryKind = "pending", "source_missing"
	}
	if it.Dataset == "TaiwanStockKBar" && (status == "fetched" || status == "no_data" || status == "pending") {
		var incomplete bool
		e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM intraday_recovery r WHERE kind='stock' AND symbol=$1 AND query_date=$2 AND EXISTS(
		SELECT 1 FROM generate_series(r.gap_start,r.gap_end-interval '1 minute',interval '1 minute') t WHERE NOT EXISTS(SELECT 1 FROM official_minutes o WHERE o.symbol=r.symbol AND o.date=r.trading_date AND o.minute=t AND o.session=r.session))
		AND NOT stock_gap_volume_verified(r.symbol,r.trading_date,r.session,r.gap_end))`, it.Symbol, it.End).Scan(&incomplete)
		if e != nil {
			return e
		}
		if incomplete {
			status = "pending"
			retryKind = "source_missing"
			msg = "正式分鐘資料仍缺少待補區間，已保存部分資料，等待重試"
			if it.Attempts >= 3 {
				msg = "來源資料尚待核對，保留缺口；沿用本工作定期檢查修訂"
			}
		}
	}
	if retryKind != "" && it.Dataset != "TaiwanStockKBar" {
		var evidenceState string
		var reason string
		var owner bool
		err := tx.QueryRow(ctx, `SELECT CASE WHEN scope.daily THEN postclose_gap_evidence(i.dataset,i.symbol,i.end_date) ELSE postclose_dataset_evidence(i.dataset,i.symbol,i.end_date) END,
 coalesce(absence.message,''),claim_postclose_gap(i,CASE WHEN $2 IN ('release-dataset','release-repair') THEN i.end_date ELSE i.start_date END)
 FROM job_items i CROSS JOIN LATERAL (SELECT i.start_date=i.end_date OR ($2 IN ('release-dataset','release-repair') AND $3='publication') AS daily) scope
 LEFT JOIN LATERAL trading_gap_absence(i.dataset,i.symbol,i.end_date) absence ON scope.daily
 WHERE i.id=$1`, it.ID, j.Params.Purpose, retryKind).Scan(&evidenceState, &reason, &owner)
		if err != nil {
			return err
		}
		switch {
		case evidenceState != "":
			status, retryKind, coverageStatus = evidenceState, "", evidenceState
			msg = "已依當日資料或交易日曆完成核對"
			if reason != "" && evidenceState != "fetched" {
				msg = reason
			}
		case !owner:
			status, retryKind = "superseded", ""
			msg = "同一缺口已由既有項目接續"
		}
	}
	delay := time.Hour
	if it.Attempts == 1 {
		delay = 30 * time.Minute
	}
	if retryKind != "" {
		delay = store.MissingDataRetry(it.Attempts)
	}
	source := "finmind"
	if strings.HasPrefix(it.Dataset, "official:") {
		source = "official"
	}
	if it.Dataset != branchReport {
		coverageStatus = status
	}
	if evidence != nil && it.Dataset == branchReport {
		// Retain the primary source's empty response separately from the independently verified coverage.
		_, e = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message)
 VALUES($1,$2,$3,$4,'finmind','source_missing',0,'原來源未提供該日券商分價明細')
 ON CONFLICT(symbol,dataset,start_date,end_date,source) DO UPDATE SET status=excluded.status,rows=0,message=excluded.message,checked_at=now()`, it.Symbol, it.Dataset, it.Start, it.End)
		if e != nil {
			return e
		}
		source = "fubon_tick_verified"
	}
	_, e = tx.Exec(ctx, `UPDATE job_items SET state=$2,row_count=$3,message=$4,lease_until=NULL,execution_id=NULL,finished_at=CASE WHEN $2='pending' THEN NULL ELSE now() END,next_run=CASE WHEN $2='pending' THEN now()+$8*interval '1 second' ELSE next_run END,fetch_ms=fetch_ms+$5,save_ms=save_ms+$6,retry_kind=$7 WHERE id=$1`, it.ID, status, len(rows), msg, fetchMS, time.Since(start).Milliseconds(), retryKind, delay.Seconds())
	if e != nil {
		return e
	}
	if retryKind != "" || status == "failed" {
		if _, e = tx.Exec(ctx, `INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count) VALUES($1,$2,$3,$4,$5,$6)`, j.ID, it.ID, it.Attempts, status, msg, len(rows)); e != nil {
			return e
		}
	}
	_, e = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message) VALUES($1,$2,$3,$4,$8,$5,$6,$7) ON CONFLICT(symbol,dataset,start_date,end_date,source) DO UPDATE SET status=excluded.status,rows=excluded.rows,message=excluded.message,checked_at=now()`, it.Symbol, it.Dataset, it.Start, it.End, coverageStatus, len(rows), msg, source)
	if e != nil {
		return e
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	// Serialize the count refresh, after item commits, to avoid stale concurrent totals.
	tx, e = w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT id FROM jobs WHERE id=$1 FOR UPDATE`, j.ID); e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE jobs SET done=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state NOT IN ('pending','running')),failed=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state='failed'),updated_at=now() WHERE id=$1`, j.ID)
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}
