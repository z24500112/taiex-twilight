package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
	"log"
	"sort"
	"time"
	"twstock/internal/provider"
	"twstock/internal/quality"
	"twstock/internal/security"
	"twstock/internal/store"
)

type Worker struct {
	S                *store.Store
	Redis            *redis.Client
	Vault            *security.Vault
	Bootstrap        bool
	Concurrency      int
	Calculation      bool
	Minutes          bool
	seededAnalysis   string
	calculationSteps int
	Lane             string
	// insiderHistoryIdle is when the insider backfill last found no month to
	// queue.
	insiderHistoryIdle time.Time
	// dividendNight is the night the stocks short of dividend coverage were last
	// looked for.
	dividendNight string
	// sitca is the funds' holdings report page an import job posts its
	// queries from, read at sitcaOpened.
	sitca       sitcaReport
	sitcaOpened time.Time
	// DispositionMail mails the evening's 處置股 news to a member; without it
	// the mails wait (a dry run needs none).
	DispositionMail MemberMailer
}

// Each service recovers and claims only its own jobs. Mixed dataset requests
// remain with the download coordinator; pure minute corrections are independent.
// The MOPS pages and the TWSE document server are sources of their own, each
// with its own request pacing, so their jobs have lanes beside the FinMind
// downloads instead of queuing behind them. The funds' holdings report of the
// SITCA shares the MOPS lane: both read filings a page at a time.
const workerLaneSQL = `($1='' OR ($1='calculation' AND kind IN ('recalculate','quality_audit'))
 OR ($1='minute' AND kind='datasets' AND params->'datasets'='["TaiwanStockKBar"]'::jsonb)
 OR ($1='mops' AND kind IN ('mops-income','mops-conferences','mops-insiders','sitca-holdings'))
 OR ($1='document' AND kind='mops-function')
 OR ($1='download' AND kind NOT IN ('recalculate','quality_audit','mops-income','mops-conferences','mops-insiders','sitca-holdings','mops-function')
 AND NOT COALESCE(kind='datasets' AND params->'datasets'='["TaiwanStockKBar"]'::jsonb,false)))`

// SourceLanes run beside the download lane in the worker service: the MOPS
// statements and conferences, and the financial report PDFs.
var SourceLanes = map[string]int64{"mops": 7712322, "document": 7712323}

type Params struct {
	Purpose  string   `json:"purpose,omitempty"`
	Datasets []string `json:"datasets,omitempty"`
	Broker   string   `json:"broker,omitempty"`
	Start    string   `json:"start"`
	End      string   `json:"end"`
	Symbols  []string `json:"symbols"`
	RuleID   int64    `json:"rule_id"`
	Profile  string   `json:"profile"`
	Market   string   `json:"market"`
}
type job struct {
	ID       int64
	Kind     string
	Params   Params
	Prepared bool
	Grouped  bool
}

func (w *Worker) Run(ctx context.Context) error {
	conn, e := w.S.DB.Acquire(ctx)
	if e != nil {
		return e
	}
	defer conn.Release()
	lockID := int64(7712302)
	if id, ok := SourceLanes[w.Lane]; ok {
		lockID = id
	} else {
		w.Lane = "download"
	}
	if w.Calculation {
		lockID = 7712320
		w.Lane = "calculation"
	}
	if w.Minutes {
		lockID = 7712321
		w.Lane = "minute"
	}
	var locked bool
	if e = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock($1,hashtext(current_schema()))", lockID).Scan(&locked); e != nil {
		return e
	}
	if !locked {
		return fmt.Errorf("另一個資料 worker 已在執行")
	}
	defer conn.Exec(context.Background(), "SELECT pg_advisory_unlock($1,hashtext(current_schema()))", lockID)
	defer func() {
		// All lane work has drained before Run returns. A graceful stop expires
		// our leases; a crash leaves them for normal time-based recovery.
		release, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		w.S.DB.Exec(release, `UPDATE job_items SET lease_until=now() WHERE state='running' AND job_id IN (SELECT id FROM jobs WHERE kind NOT IN ('backtest','screening','market_data') AND `+workerLaneSQL+`)`, w.Lane)
		w.S.DB.Exec(release, `UPDATE jobs SET lease_until=now() WHERE state='running' AND kind NOT IN ('backtest','screening','market_data') AND `+workerLaneSQL, w.Lane)
	}()
	// Parent leases belong to this lane; item leases are recovered atomically on claim.
	_, e = w.S.DB.Exec(ctx, `UPDATE jobs SET state='queued',lease_until=NULL WHERE state='running' AND (lease_until IS NULL OR lease_until<now()) AND kind NOT IN ('backtest','screening','market_data') AND `+workerLaneSQL, w.Lane)
	if e != nil {
		return e
	}
	if w.Bootstrap && w.Lane == "download" {
		var count int
		w.S.DB.QueryRow(ctx, "SELECT count(*) FROM jobs WHERE kind='bootstrap'").Scan(&count)
		if count == 0 {
			now := store.TaipeiNow()
			end := now.AddDate(0, 0, -1)
			if now.Hour() >= 21 {
				end = now
			}
			_, e = w.S.Queue(ctx, "bootstrap", Params{Start: now.AddDate(-5, 0, 0).Format("2006-01-02"), End: end.Format("2006-01-02")}, nil)
			if e != nil {
				return e
			}
		}
	}
	if e := quality.Seed(ctx, w.S); e != nil {
		return e
	}
	if w.Lane == "download" {
		scheduleCtx, stop := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { defer close(done); w.runSchedules(scheduleCtx) }()
		checksDone := make(chan struct{})
		go func() { defer close(checksDone); w.runTradingGapChecks(scheduleCtx) }()
		evidenceDone := make(chan struct{})
		go func() { defer close(evidenceDone); w.runMinuteEvidence(scheduleCtx) }()
		usageDone := make(chan struct{})
		go func() { defer close(usageDone); w.runUsageSync(scheduleCtx) }()
		defer func() { stop(); <-done; <-checksDone; <-evidenceDone; <-usageDone }()
	}
	lastRefresh := time.Time{}
	for ctx.Err() == nil {
		if time.Since(lastRefresh) >= 15*time.Second {
			_, _ = w.S.DB.Exec(ctx, `UPDATE jobs SET state='queued',lease_until=NULL WHERE state='running' AND lease_until<now() AND kind NOT IN ('backtest','screening','market_data') AND `+workerLaneSQL, w.Lane)
			if w.Lane == "download" || w.Lane == "calculation" {
				if err := w.dispatchReleaseRepairs(ctx); err != nil {
					log.Printf("release repairs: %v", err)
				}
			}
			if w.Calculation {
				if err := w.adoptAutomaticBacklog(ctx); err != nil {
					log.Printf("automatic backlog: %v", err)
				}
				if err := w.dispatchAnalysisRefresh(ctx); err != nil {
					log.Printf("analysis dispatch: %v", err)
				}
			}
			lastRefresh = time.Now()
		}
		j, e := w.claim(ctx)
		if errors.Is(e, pgx.ErrNoRows) {
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(2 * time.Second):
				continue
			}
		}
		if e != nil {
			log.Printf("worker claim: %v", e)
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(5 * time.Second):
				continue
			}
		}
		e = w.step(ctx, j)
		if e != nil && ctx.Err() == nil {
			w.fail(ctx, j, e)
		}
	}
	return nil
}
func (w *Worker) claim(ctx context.Context) (job, error) {
	return w.claimAt(ctx, time.Now())
}

// claimClass ranks a job after the post-close grants: release repairs, then
// the daily pipeline (official checks, recalculation, quality audits, the core
// and daily chip downloads), then other requests by how targeted they are.
// The daily pipeline keeps its order; from class 3 on, jobs of one class take
// turns, least recently served first, so a request of a few items does not
// wait for a long backfill of the same class to finish.
const claimClass = `(CASE WHEN params->>'purpose' IN ('release-repair','intraday-recovery') THEN -1 WHEN params->>'purpose' IN ('minute-history','minute-archive') THEN 5 WHEN params->>'purpose'='chip-market-daily' THEN 2 WHEN params->>'purpose'='chip-history' THEN CASE WHEN NULLIF(params->>'end','')::date>=CURRENT_DATE-30 THEN 4 ELSE 6 END WHEN kind='recalculate' THEN 0 WHEN kind='quality_audit' THEN 1 WHEN kind='official' AND pipeline_id IS NOT NULL THEN 0 WHEN kind='daily' OR (kind='datasets' AND stage='core') THEN 1 WHEN kind='datasets' AND params->>'purpose'='main-window' THEN 2 WHEN kind='official' THEN 2 WHEN kind='datasets' AND COALESCE(jsonb_array_length(NULLIF(params->'symbols','null'::jsonb)),0)>0 THEN 3 WHEN kind='datasets' AND NULLIF(params->>'end','')::date-NULLIF(params->>'start','')::date<=10 THEN 4 WHEN kind='datasets' THEN 5 ELSE 4 END)`

func (w *Worker) claimAt(ctx context.Context, at time.Time) (job, error) {
	var j job
	var p, c []byte
	// Keep first publication responsive while continuous source revisions arrive.
	// Periodically give one step to the least recently served ready background job.
	const foregroundBurst = 16
	backgroundTurn := w.Lane == "calculation" && w.calculationSteps >= foregroundBurst
	const background = `params->>'purpose' IN ('auto-analysis','auto-quality','deferred-quality')`
	e := w.S.DB.QueryRow(ctx, store.PostcloseClaimCTE("$2")+`UPDATE jobs SET state='running',started_at=COALESCE(started_at,now()),lease_until=now()+interval '30 minutes',updated_at=now()
 WHERE id=(SELECT id FROM jobs WHERE kind NOT IN ('backtest','screening','market_data') AND `+workerLaneSQL+` AND state IN ('queued','waiting') AND next_run<=$2
 AND NOT EXISTS(SELECT 1 FROM job_dependencies d JOIN jobs p ON p.id=d.prerequisite_id WHERE d.job_id=jobs.id AND p.state NOT IN ('completed','completed_with_errors') AND NOT ((jobs.kind='daily' OR (jobs.stage='quality' AND p.stage='analysis')) AND first_pass_deferred(p.id)))
 AND NOT (COALESCE(params->>'purpose','')='release-daily' AND COALESCE((checkpoint->>'prepared')::boolean,false) AND EXISTS(SELECT 1 FROM dataset_schedule_runs r WHERE r.pipeline_id=jobs.id AND r.state NOT IN ('completed','completed_with_errors') AND NOT first_pass_deferred(r.job_id)))
 AND NOT EXISTS(SELECT 1 FROM jobs root WHERE root.id=jobs.pipeline_id AND root.id<>jobs.id AND root.state='paused')
 ORDER BY CASE WHEN $3 AND `+background+` THEN updated_at END ASC NULLS LAST,
 (params->>'purpose'='current-analysis') IS TRUE DESC,
 CASE WHEN params->>'purpose'='current-analysis' THEN params->>'end' END DESC NULLS LAST,
 (`+store.PostcloseParent+`) DESC,
 CASE params->>'purpose' WHEN 'auto-analysis' THEN 3 WHEN 'deferred-quality' THEN 4 ELSE 0 END,
 `+claimClass+`,
 CASE WHEN params->>'purpose' IN ('minute-history','minute-archive') THEN params->>'end' END DESC NULLS LAST,
 CASE WHEN `+claimClass+`>=3 THEN updated_at END,id
 FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,kind,params,checkpoint`, w.Lane, at, backgroundTurn).Scan(&j.ID, &j.Kind, &p, &c)
	if e != nil {
		return j, e
	}
	if e = json.Unmarshal(p, &j.Params); e != nil {
		return j, e
	}
	var cp map[string]any
	json.Unmarshal(c, &cp)
	j.Prepared, _ = cp["prepared"].(bool)
	j.Grouped, _ = cp["grouped"].(bool)
	if w.Lane == "calculation" {
		if backgroundTurn && (j.Params.Purpose == "auto-analysis" || j.Params.Purpose == "auto-quality" || j.Params.Purpose == "deferred-quality") {
			w.calculationSteps = 0
		} else if !backgroundTurn {
			w.calculationSteps++
		}
	}
	return j, nil
}
func (w *Worker) client(ctx context.Context) (*provider.Client, bool, error) {
	var enc string
	var paid, enabled bool
	e := w.S.DB.QueryRow(ctx, "SELECT encrypted_token,paid_enabled,enabled FROM providers WHERE id='finmind'").Scan(&enc, &paid, &enabled)
	if e != nil {
		return nil, false, e
	}
	if !enabled {
		return nil, false, &provider.Error{Kind: "disabled", Message: "FinMind 已停用"}
	}
	token, e := w.Vault.Decrypt(enc)
	if e != nil {
		return nil, false, fmt.Errorf("無法解密 FinMind 金鑰，請檢查本機密鑰檔")
	}
	return provider.New(token), paid, nil
}
func (w *Worker) waitProvider(ctx context.Context) error {
	return provider.WaitBudget(ctx, w.S, false)
}
func (w *Worker) step(ctx context.Context, j job) error {
	if j.Kind == "quality_audit" {
		return w.qualityStep(ctx, j)
	}
	if j.Kind == "datasets" {
		return w.datasetStep(ctx, j)
	}
	if j.Kind == "mops-income" {
		return w.mopsIncomeStep(ctx, j)
	}
	if j.Kind == "mops-function" {
		return w.mopsFunctionStep(ctx, j)
	}
	if j.Kind == "mops-conferences" {
		return w.mopsConferenceStep(ctx, j)
	}
	if j.Kind == "mops-insiders" {
		return w.mopsInsiderStep(ctx, j)
	}
	if j.Kind == SITCAHoldingsKind {
		return w.sitcaHoldingsStep(ctx, j)
	}
	if j.Kind == "official" {
		if j.Params.Purpose == "daily-core" {
			return w.officialCoreStep(ctx, j)
		}
		if j.Params.Purpose == "history-gaps" {
			return w.officialHistoryGapStep(ctx, j)
		}
		if j.Params.Purpose == MarginCheckPurpose {
			return w.marginCheckStep(ctx, j)
		}
		if j.Params.Purpose == ValuationCheckPurpose {
			return w.valuationCheckStep(ctx, j)
		}
		if j.Params.Purpose == LendingCheckPurpose {
			return w.lendingCheckStep(ctx, j)
		}
		if j.Params.Purpose == RevenueCheckPurpose {
			return w.revenueCheckStep(ctx, j)
		}
		if j.Params.Purpose == InstitutionCheckPurpose {
			return w.institutionCheckStep(ctx, j)
		}
		if j.Params.Market == "psb" {
			return w.officialPSBStep(ctx, j)
		}
		// The exchanges publish nothing for a closed day and answer with
		// another date, so the check would be retried every minute forever.
		closed, e := w.minuteSessionClosed(ctx, j.Params.End)
		if e != nil {
			return e
		}
		if closed {
			_, e = w.S.DB.Exec(ctx, "UPDATE jobs SET state='completed',message=$2,lease_until=NULL,updated_at=now() WHERE id=$1", j.ID, closedOfficialMessage)
			return e
		}
		reports := []map[string]any{}
		for _, market := range []string{"twse", "tpex"} {
			if j.Params.Market != "" && market != j.Params.Market {
				continue
			}
			for _, institutional := range []bool{false, true} {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(2 * time.Second):
				}
				r, e := w.officialDay(ctx, market, j.Params.End, institutional)
				if e != nil {
					return e
				}
				reports = append(reports, r)
			}
		}
		if j.Params.Market == "" || j.Params.Market == "twse" {
			r, e := w.officialShares(ctx, j.Params.End)
			if e != nil {
				return e
			}
			reports = append(reports, r)
		}
		if j.Params.Market == "" {
			r, e := w.officialEmergingShares(ctx, j.Params.End)
			if e != nil {
				return e
			}
			reports = append(reports, r)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Second):
			}
			r, e = w.officialDay(ctx, "emerging", j.Params.End, false)
			if e != nil {
				return e
			}
			reports = append(reports, r)
		}
		_, e = w.S.DB.Exec(ctx, "UPDATE jobs SET state='completed',report=$2,message='官方補缺與交叉核對完成',updated_at=now() WHERE id=$1", j.ID, marshal(reports))
		return e
	}
	if j.Kind == "recalculate" {
		return w.recalculateStep(ctx, j)
	}
	if j.Prepared {
		return w.downloadBatch(ctx, j)
	}
	c, paid, e := w.client(ctx)
	if e != nil {
		return e
	}
	if !j.Prepared {
		if j.Params.Start == "" {
			j.Params.Start = store.TaipeiNow().AddDate(-5, 0, 0).Format("2006-01-02")
		}
		if j.Params.End == "" {
			j.Params.End = store.TaipeiNow().AddDate(0, 0, -1).Format("2006-01-02")
		}
		start, e := time.Parse("2006-01-02", j.Params.Start)
		if e != nil {
			return e
		}
		warm := start.AddDate(0, 0, -120).Format("2006-01-02")
		if e = w.waitProvider(ctx); e != nil {
			return e
		}
		if e = w.syncMaster(ctx, c, warm, j.Params.End); e != nil {
			return e
		}
		var actualEnd string
		if e = w.S.DB.QueryRow(ctx, "SELECT COALESCE(max(date)::text,'') FROM calendar WHERE is_open AND date<=$1", j.Params.End).Scan(&actualEnd); e != nil {
			return e
		}
		if actualEnd == "" {
			return fmt.Errorf("交易日曆尚無可用日期")
		}
		// Keep the scheduled day stable across restarts and late calendar releases.
		if j.Params.Purpose == "release-daily" && actualEnd != j.Params.End {
			closed, err := w.minuteSessionClosed(ctx, j.Params.End)
			if err != nil {
				return err
			}
			if !closed {
				return &provider.Error{Kind: "publication", Message: "等待排程交易日的正式日曆", RetryAfter: 15 * time.Minute}
			}
			_, err = w.S.DB.Exec(ctx, `UPDATE jobs SET state='completed_with_errors',checkpoint='{"prepared":true,"closed_session":true}',message='交易日曆確認休市',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'`, j.ID)
			return err
		}
		j.Params.End = actualEnd
		if j.Kind == "daily" {
			if e = w.dailyWindow(ctx, &j); e != nil {
				return e
			}
		}
		var warmDate string
		e = w.S.DB.QueryRow(ctx, "SELECT date::text FROM calendar WHERE market='all' AND is_open AND date<$1 ORDER BY date DESC OFFSET 59 LIMIT 1", j.Params.Start).Scan(&warmDate)
		if e == nil {
			warm = warmDate
		} else if e != pgx.ErrNoRows {
			return e
		}
		if j.Kind == "daily" {
			warm = j.Params.Start
		}
		if e = w.prepareItems(ctx, j, warm, paid); e != nil {
			return e
		}
		_, e = w.S.DB.Exec(ctx, "UPDATE jobs SET state='queued',params=$2,checkpoint=$3,message='標的與交易日已同步，開始分批下載',updated_at=now() WHERE id=$1 AND state='running'", j.ID, marshal(j.Params), marshal(map[string]any{"prepared": true, "warmup_start": warm}))
		return e
	}
	return nil
}

func (w *Worker) prepareItems(ctx context.Context, j job, start string, paid bool) error {
	q := "SELECT symbol,market FROM instruments WHERE kind IN ('stock','etf') AND (delisted_on IS NULL OR delisted_on>=$1) ORDER BY symbol"
	rows, e := w.S.DB.Query(ctx, q, start)
	if e != nil {
		return e
	}
	symbols := []string{}
	markets := map[string]string{}
	for rows.Next() {
		var s, market string
		rows.Scan(&s, &market)
		symbols = append(symbols, s)
		markets[s] = market
	}
	rows.Close()
	if e = rows.Err(); e != nil {
		return e
	}
	if len(j.Params.Symbols) > 0 {
		symbols = j.Params.Symbols
	}
	priority := map[string]int{"2330": 0, "0050": 1, "8299": 2, "7751": 3}
	sort.SliceStable(symbols, func(i, k int) bool {
		a, ok := priority[symbols[i]]
		if !ok {
			a = 100
		}
		b, ok := priority[symbols[k]]
		if !ok {
			b = 100
		}
		return a < b
	})
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	if j.Kind == "bootstrap" {
		if _, e = tx.Exec(ctx, "INSERT INTO jobs(kind,params,message) VALUES('official',$1,'首次匯入：先提供最近交易日的全市場行情')", marshal(Params{End: j.Params.End})); e != nil {
			return e
		}
	}
	if j.Kind == "daily" {
		if e = w.prepareDailyItems(ctx, tx, j, symbols, paid); e != nil {
			return e
		}
		return tx.Commit(ctx)
	}
	datasets := []string{"prices", "institutions", "shares"}
	if paid {
		datasets = append(datasets, "broker")
	}
	for _, symbol := range symbols {
		for _, ds := range datasets {
			if j.Kind == "daily" && (markets[symbol] == "twse" || markets[symbol] == "tpex") && ds != "broker" {
				continue
			}
			_, e = tx.Exec(ctx, "INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", j.ID, symbol, ds, start, j.Params.End)
			if e != nil {
				return e
			}
		}
		if !paid {
			_, e = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,message) VALUES($1,'broker',$2,$3,'finmind','subscription_required','免費模式未啟用主力資料，可用檔案補入或設定付費 API')
 ON CONFLICT(symbol,dataset,start_date,end_date,source) DO NOTHING`, symbol, start, j.Params.End)
			if e != nil {
				return e
			}
		}
	}
	_, e = tx.Exec(ctx, "UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=$1) WHERE id=$1", j.ID)
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}
func (w *Worker) itemResult(ctx context.Context, j job, itemID int64, symbol, ds, start, end, status string, count int, message string) error {
	return w.itemSourceResult(ctx, j, itemID, symbol, ds, start, end, status, count, message, "finmind")
}
func (w *Worker) itemSourceResult(ctx context.Context, j job, itemID int64, symbol, ds, start, end, status string, count int, message, source string) error {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	_, e = tx.Exec(ctx, "UPDATE job_items SET state=$2,row_count=$3,message=$4 WHERE id=$1", itemID, status, count, message)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message) VALUES($1,$2,$3,$4,$8,$5,$6,$7)
 ON CONFLICT(symbol,dataset,start_date,end_date,source) DO UPDATE SET status=excluded.status,rows=excluded.rows,message=excluded.message,checked_at=now()`, symbol, ds, start, end, status, count, message, source)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `UPDATE jobs SET done=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state NOT IN ('pending','running')),
 failed=(SELECT count(*) FROM job_items WHERE job_id=$1 AND state='failed'),updated_at=now() WHERE id=$1`, j.ID)
	if e != nil {
		return e
	}
	if e = tx.Commit(ctx); e != nil {
		return e
	}
	_, e = w.S.DB.Exec(ctx, "UPDATE jobs SET state='queued',lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'", j.ID)
	return e
}

// sequentialItemStates are the item states a sequential step (MOPS income and
// notes, official history, PSB) picks from. Such a step marks its one item
// running and settles it before it returns, and only one worker holds the job,
// so an item still running when the next step starts was left by a worker that
// restarted mid-item; without taking it up again it would stay running after
// the job completes and keep later scheduled jobs from queuing its quarter.
const sequentialItemStates = `('pending','running')`

func (w *Worker) finish(ctx context.Context, j job) error {
	report, e := w.S.JSON(ctx, `SELECT jsonb_build_object('dataset',dataset,'status',state,'items',count(*),'rows',sum(row_count)) FROM job_items WHERE job_id=$1 GROUP BY dataset,state ORDER BY dataset,state`, j.ID)
	if e != nil {
		return e
	}
	var failures int
	var closedOnly bool
	if e = w.S.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE state IN ('failed','unavailable')),
 count(*)>0 AND COALESCE(bool_and(dataset='TaiwanStockKBar' AND state='no_data' AND message=$2),false)
 FROM job_items WHERE job_id=$1`, j.ID, closedMinuteMessage).Scan(&failures, &closedOnly); e != nil {
		return e
	}
	state := "completed"
	message := "匯入完成；請查看資料覆蓋與缺口報告"
	switch j.Kind {
	case "recalculate":
		message = "本批計算結果已發布"
	case "quality_audit":
		message = "本批標的查核完成"
	case SITCAHoldingsKind:
		message = "投信基金季持股匯入完成"
	}
	if j.Params.Purpose == "release-repair" {
		message = "本批缺口回補已處理，明細保留各項結果"
	}
	if closedOnly {
		message = closedMinuteMessage
	}
	if failures > 0 {
		state = "completed_with_errors"
	}
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return e
	}
	defer tx.Rollback(ctx)
	updated, e := tx.Exec(ctx, "UPDATE jobs SET state=$2,report=CASE WHEN kind='official' THEN report ELSE $3 END,message=$4,lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'", j.ID, state, marshal(report), message)
	if e != nil || updated.RowsAffected() == 0 {
		return e
	}
	// Imports of market data are cross-checked against the exchanges' own
	// quotes. The MOPS and SITCA imports read filings, not market data.
	if j.Kind != "quality_audit" && j.Kind != "recalculate" && j.Kind != "daily" && j.Kind != "datasets" && j.Kind != "official" &&
		j.Kind != "mops-income" && j.Kind != "mops-function" && j.Kind != "mops-conferences" && j.Kind != "mops-insiders" && j.Kind != SITCAHoldingsKind {
		_, e = tx.Exec(ctx, `INSERT INTO jobs(kind,params) VALUES('official',$1)`, marshal(Params{End: j.Params.End}))
	}
	if !j.Grouped && j.Kind == "recalculate" && (j.Params.Purpose == "auto-analysis" || j.Params.Purpose == "current-analysis") {
		var symbols []string
		e = tx.QueryRow(ctx, `SELECT coalesce(array_agg(DISTINCT symbol),'{}') FROM job_items WHERE job_id=$1 AND state='fetched'`, j.ID).Scan(&symbols)
		if e == nil {
			e = queueGroupQuality(ctx, tx, j.Params.End, symbols)
		}
	}
	if e != nil {
		return e
	}
	return tx.Commit(ctx)
}
func (w *Worker) fail(ctx context.Context, j job, e error) {
	state, msg, delay := "waiting", "工作暫時失敗，稍後自動重試", time.Minute
	var pe *provider.Error
	if errors.As(e, &pe) {
		msg = pe.Message
		if pe.RetryAfter > 0 {
			delay = pe.RetryAfter
		}
		if pe.Kind == "auth" || pe.Kind == "disabled" || pe.Kind == "profile_required" {
			state = "needs_input"
		}
	}
	if pe == nil {
		log.Printf("job %d %s: %v", j.ID, j.Kind, e)
		msg = "處理失敗，請查看管理者診斷紀錄"
	}
	w.S.DB.Exec(ctx, "UPDATE jobs SET state=$2,message=$3,next_run=$4,lease_until=NULL,updated_at=now() WHERE id=$1 AND state='running'", j.ID, state, msg, time.Now().Add(delay))
}
func (w *Worker) schedule(ctx context.Context) {
	var hasData bool
	w.S.DB.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM prices)").Scan(&hasData)
	if !hasData {
		return
	}
	now := store.TaipeiNow()
	target := now
	if now.Hour() < 21 {
		target = now.AddDate(0, 0, -1)
	}
	var end string
	w.S.DB.QueryRow(ctx, "SELECT COALESCE(max(date)::text,'') FROM calendar WHERE is_open AND date<=$1", target.Format("2006-01-02")).Scan(&end)
	// After 21:00 a weekday may not yet be in yesterday's cached calendar; master refresh verifies it.
	if now.Hour() >= 21 && now.Weekday() != time.Saturday && now.Weekday() != time.Sunday {
		end = now.Format("2006-01-02")
	}
	if end == "" {
		return
	}
	key := "scheduled:" + end
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return
	}
	defer tx.Rollback(ctx)
	var latest *time.Time
	tx.QueryRow(ctx, "SELECT max(date) FROM prices").Scan(&latest)
	var exists bool
	tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM jobs WHERE kind='bootstrap' AND state NOT IN ('completed','completed_with_errors','paused'))").Scan(&exists)
	if exists && latest != nil && latest.Format("2006-01-02") >= end {
		return
	}
	result, e := tx.Exec(ctx, "INSERT INTO settings(key,value) VALUES($1,'{}') ON CONFLICT DO NOTHING", key)
	if e != nil || result.RowsAffected() == 0 {

		return
	}
	var start string
	tx.QueryRow(ctx, "SELECT COALESCE(min(date)::text,'') FROM (SELECT DISTINCT date FROM calendar WHERE is_open AND date<=$1 ORDER BY date DESC LIMIT 5) t", end).Scan(&start)
	if start == "" {
		start = target.AddDate(0, 0, -10).Format("2006-01-02")
	}
	_, e = tx.Exec(ctx, "INSERT INTO jobs(kind,params,message) VALUES('daily',$1,'排程盤後更新與最近五日修訂核對')", marshal(Params{Start: start, End: end}))
	if e == nil {
		tx.Commit(ctx)
	}
}
