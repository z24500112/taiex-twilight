package marketdata

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"log"
	"sort"
	"sync"
	"time"
	"twstock/internal/provider"
	"twstock/internal/security"
	"twstock/internal/store"
)

type Worker struct {
	S          *store.Store
	Vault      *security.Vault
	calendarMu sync.RWMutex
	archiveMu  sync.Mutex
	r4         r4State
	reviewed   time.Time // last check of every recovery range, old ones too
}
type Schedule struct {
	Dataset   string `json:"dataset"`
	Name      string `json:"name"`
	Time      string `json:"time"`
	Published string `json:"published_time"`
	Note      string `json:"note"`
}

var Schedules = []Schedule{{"taiex_minute", "加權指數正式分鐘", "16:00", "15:50", "交易日更新，核對最近五日"}, {"future_daily", "臺指期日行情", "16:40", "16:30", "分合約及日夜盤"}, {"future_minute", "臺指期正式分鐘", "16:40", "16:30", "日曆日期下載，轉換所屬交易日"}, {"index_daily", "加權／櫃買日行情", "17:40", "17:30", "價格指數；市場成交量另外標示"}, {"tpex_minute", "櫃買指數揭示序列", "17:40", "", "本站檢查時間，非來源承諾發布時間"}, {activityDataset, "加權市場分鐘量額", "17:40", "", "一般交易統計，核對最近五日；本站檢查時間"}}

func (w *Worker) client(ctx context.Context, live bool) (*provider.Client, error) {
	var enc string
	var enabled bool
	e := w.S.DB.QueryRow(ctx, `SELECT encrypted_token,enabled AND sponsor_verified FROM providers WHERE id='finmind'`).Scan(&enc, &enabled)
	if e != nil {
		return nil, e
	}
	if !enabled {
		return nil, &provider.Error{Kind: "authentication", Message: "資料來源尚未啟用或授權待驗證"}
	}
	token, e := w.Vault.Decrypt(enc)
	if e != nil {
		return nil, e
	}
	c := provider.New(token)
	c.Before = func(ctx context.Context) error { return provider.WaitBudget(ctx, w.S, live) }
	return c, nil
}
func (w *Worker) Queue(ctx context.Context, key, date string, tasks []Task, uid *int64) (int64, error) {
	tx, e := w.S.DB.Begin(ctx)
	if e != nil {
		return 0, e
	}
	defer tx.Rollback(ctx)
	_, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "market:"+key+date)
	if e != nil {
		return 0, e
	}
	var id int64
	e = tx.QueryRow(ctx, `SELECT job_id FROM market_schedule_runs WHERE dataset=$1 AND date=$2`, key, date).Scan(&id)
	if e == nil {
		return id, nil
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return 0, e
	}
	// A bootstrap, daily recheck and manual recheck may target the same date.
	// Reuse active quantity work, including paused work, instead of multiplying
	// quota-waiting items. Completed dates can still receive later revisions.
	scheduled := false
	for _, sc := range Schedules {
		if sc.Dataset == key {
			scheduled = true
			break
		}
	}
	filtered := make([]Task, 0, len(tasks))
	activityDates := map[string]bool{}
	for _, t := range tasks {
		if t.Dataset == activityDataset {
			activityDates[t.Start] = true
		}
	}
	orderedDates := make([]string, 0, len(activityDates))
	for d := range activityDates {
		orderedDates = append(orderedDates, d)
	}
	sort.Strings(orderedDates)
	for _, d := range orderedDates {
		if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "market-activity:"+d); e != nil {
			return 0, e
		}
	}
	var reusedJob int64
	for _, t := range tasks {
		if scheduled || t.Dataset == activityDataset {
			var existing, itemID int64
			e = tx.QueryRow(ctx, `SELECT i.job_id,i.id FROM job_items i JOIN jobs j ON j.id=i.job_id
			 WHERE i.dataset=$1 AND i.symbol=$2 AND i.start_date=$3 AND i.end_date=$4 AND i.state IN ('pending','running')
			 AND ($5<>'future_minute' OR i.dataset<>'future_minute' OR
     (i.start_date<$6::date AND (j.params->>'purpose' IS DISTINCT FROM 'future_minute' OR
       j.params->>'end'>=coalesce((SELECT min(date)::text FROM market_calendar WHERE is_open AND date>i.start_date),$6::text)))
     OR (j.params->>'purpose'='future_minute' AND j.params->>'end'=$6::text))
     AND j.kind='market_data' AND j.state IN ('queued','waiting','running','paused','needs_input') AND j.resolved_at IS NULL
			 ORDER BY i.id LIMIT 1`, t.Dataset, t.Product, t.Start, t.End, key, date).Scan(&existing, &itemID)
			if e == nil {
				if scheduled {
					if _, e = tx.Exec(ctx, `INSERT INTO postclose_shared_items(day,source,dataset,job_id,symbol,item_dataset,item_day,exact_item_id)
                    VALUES($1,'market',$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, date, key, existing, t.Product, t.Dataset, t.Start, itemID); e != nil {
						return 0, e
					}
				}
				reusedJob = existing
				continue
			}
			if !errors.Is(e, pgx.ErrNoRows) {
				return 0, e
			}
		}
		filtered = append(filtered, t)
	}
	tasks = filtered
	if len(tasks) == 0 && reusedJob != 0 {
		_, e = tx.Exec(ctx, `INSERT INTO market_schedule_runs(dataset,date,due_at,job_id) VALUES($1,$2,now(),$3)`, key, date, reusedJob)
		if e != nil {
			return 0, e
		}
		return reusedJob, tx.Commit(ctx)
	}
	p, _ := json.Marshal(map[string]any{"purpose": key, "end": date, "start": date})
	e = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,total,created_by,parallelism,message) VALUES('market_data',$1,$2,$3,4,'指數／臺指期資料匯入') RETURNING id`, p, len(tasks), uid).Scan(&id)
	if e != nil {
		return 0, e
	}
	for _, t := range tasks {
		_, e = tx.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, id, t.Product, t.Dataset, t.Start, t.End)
		if e != nil {
			return 0, e
		}
	}
	_, e = tx.Exec(ctx, `INSERT INTO market_schedule_runs(dataset,date,due_at,job_id) VALUES($1,$2,now(),$3)`, key, date, id)
	if e != nil {
		return 0, e
	}
	return id, tx.Commit(ctx)
}
func (w *Worker) Bootstrap(ctx context.Context, now time.Time) (int64, error) {
	if e := w.syncCalendar(ctx, now); e != nil {
		return 0, e
	}
	end := now.In(Taipei).AddDate(0, 0, -1)
	c, e := (Repository{w.S}).Calendar(ctx)
	if e != nil {
		return 0, e
	}
	start := now.AddDate(-5, 0, 0)
	warm := 0
	for warm < 240 {
		start = start.AddDate(0, 0, -1)
		if c[start.Format("2006-01-02")] {
			warm++
		}
		if start.Before(now.AddDate(-8, 0, 0)) {
			return 0, fmt.Errorf("交易日曆不足240日暖機，請先同步日曆")
		}
	}
	es := end.Format("2006-01-02")
	tasks := []Task{{Product: "TX", Dataset: "contracts", Start: es, End: es}, {Product: "TX", Dataset: "expiry", Start: start.Format("2006-01-02"), End: es}}
	// Recent daily first, then minute history, then older monthly daily batches.
	recent := end.AddDate(0, 0, -10)
	for _, p := range []string{"TAIEX", "TPEX", "TX"} {
		ds := "index_daily"
		if p == "TX" {
			ds = "future_daily"
		}
		tasks = append(tasks, Task{Product: p, Dataset: ds, Start: recent.Format("2006-01-02"), End: es})
	}
	for d := end; !d.Before(now.AddDate(0, 0, -91)); d = d.AddDate(0, 0, -1) {
		s := d.Format("2006-01-02")
		if c[s] {
			tasks = append(tasks, Task{Product: "TAIEX", Dataset: "taiex_minute", Start: s, End: s}, Task{Product: "TPEX", Dataset: "tpex_minute", Start: s, End: s})
		}
		if c[s] || c[d.AddDate(0, 0, -1).Format("2006-01-02")] {
			tasks = append(tasks, Task{Product: "TX", Dataset: "future_minute", Start: s, End: s})
		}
	}
	for stop := recent.AddDate(0, 0, -1); !stop.Before(start); {
		begin := stop.AddDate(0, -1, 1)
		if begin.Before(start) {
			begin = start
		}
		for _, p := range []string{"TAIEX", "TPEX", "TX"} {
			ds := "index_daily"
			if p == "TX" {
				ds = "future_daily"
			}
			tasks = append(tasks, Task{Product: p, Dataset: ds, Start: begin.Format("2006-01-02"), End: stop.Format("2006-01-02")})
		}
		stop = begin.AddDate(0, 0, -1)
	}
	return w.Queue(ctx, "initial-market-history", es, tasks, nil)
}
func (w *Worker) schedule(ctx context.Context, now time.Time) error {
	c, e := (Repository{w.S}).Calendar(ctx)
	if e != nil {
		return e
	}
	today := Day(now.In(Taipei).Format("2006-01-02"))
	first := today.AddDate(0, 0, -7)
	var last *time.Time
	if e = w.S.DB.QueryRow(ctx, `SELECT least((SELECT max(date) FROM market_schedule_runs WHERE dataset='index_daily'),
 (SELECT min(r.day) FROM postclose_releases r JOIN postclose_days d USING(day) WHERE d.finished_at IS NULL AND r.source='market' AND NOT EXISTS(SELECT 1 FROM market_schedule_runs m WHERE m.dataset=r.dataset AND m.date=r.day)))`).Scan(&last); e != nil {
		return e
	}
	if last != nil && last.Before(first) {
		first = Day(last.Format("2006-01-02"))
	}
	for d := first; !d.After(today); d = d.AddDate(0, 0, 1) {
		date := d.Format("2006-01-02")
		if !c[date] {
			continue
		}
		for _, sc := range Schedules {
			due := stamp(date, sc.Time)
			if now.Before(due) {
				continue
			}
			var exists bool
			e = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_schedule_runs WHERE dataset=$1 AND date=$2)`, sc.Dataset, date).Scan(&exists)
			if e != nil {
				return e
			}
			if exists {
				continue
			}
			tasks := []Task{}
			start := d
			for n := 0; n < 4; n++ {
				v, ok := c.Previous(start)
				if !ok {
					break
				}
				start = v
			}
			for x := d; !x.Before(start); x = x.AddDate(0, 0, -1) {
				s := x.Format("2006-01-02")
				if sc.Dataset == "future_minute" {
					if !c[s] && !c[x.AddDate(0, 0, -1).Format("2006-01-02")] {
						continue
					}
				} else if !c[s] {
					continue
				}
				p := "TX"
				if sc.Dataset == "taiex_minute" || sc.Dataset == activityDataset {
					p = "TAIEX"
				}
				if sc.Dataset == "tpex_minute" {
					p = "TPEX"
				}
				if sc.Dataset == "index_daily" {
					for _, p := range []string{"TAIEX", "TPEX"} {
						tasks = append(tasks, Task{Product: p, Dataset: sc.Dataset, Start: s, End: s})
					}
				} else {
					tasks = append(tasks, Task{Product: p, Dataset: sc.Dataset, Start: s, End: s})
				}
			}
			if sc.Dataset == "future_daily" {
				tasks = append([]Task{{Product: "TX", Dataset: "contracts", Start: date, End: date}, {Product: "TX", Dataset: "expiry", Start: d.AddDate(0, -2, 0).Format("2006-01-02"), End: date}}, tasks...)
			}
			if _, e = w.Queue(ctx, sc.Dataset, date, tasks, nil); e != nil {
				return e
			}
			_, e = w.S.DB.Exec(ctx, `UPDATE market_schedule_runs SET due_at=$3 WHERE dataset=$1 AND date=$2`, sc.Dataset, date, due)
			if e != nil {
				return e
			}
		}
	}
	return nil
}
func (w *Worker) claim(ctx context.Context) (Task, error) {
	return w.claimAt(ctx, time.Now())
}
func (w *Worker) claimAt(ctx context.Context, at time.Time) (Task, error) {
	buf := make([]byte, 16)
	rand.Read(buf)
	token := hex.EncodeToString(buf)
	t := Task{}
	const available = `SELECT i.id FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE j.kind='market_data'
 AND j.state IN ('queued','waiting','running') AND ((i.state='pending' AND i.next_run<=$2) OR (i.state='running' AND i.lease_until<$2))`
	const ordered = ` ORDER BY CASE WHEN j.params->>'purpose' IN ('initial-market-history','initial-market-activity-v1') THEN 1 ELSE 0 END,i.start_date DESC,i.id FOR UPDATE OF i SKIP LOCKED LIMIT 1`
	e := w.S.DB.QueryRow(ctx, store.PostcloseClaimCTE("$2")+`UPDATE job_items SET state='running',attempts=attempts+1,execution_id=$1,started_at=now(),lease_until=now()+interval '5 minutes'
 WHERE id=COALESCE((`+available+` AND `+store.PostcloseItem+ordered+`),(`+available+ordered+`)) RETURNING id,job_id,symbol,dataset,start_date::text,end_date::text,attempts,execution_id,retry_kind,row_count,coalesce((SELECT j.params->>'end' FROM jobs j WHERE j.id=job_items.job_id AND j.params->>'purpose'='future_minute'),'')`, token, at).Scan(&t.ID, &t.Job, &t.Product, &t.Dataset, &t.Start, &t.End, &t.Attempt, &t.Execution, &t.RetryKind, &t.SavedRows, &t.Through)
	if e == nil {
		_, e = w.S.DB.Exec(ctx, `UPDATE jobs SET state='running',started_at=COALESCE(started_at,now()),updated_at=now() WHERE id=$1 AND state<>'paused'`, t.Job)
	}
	return t, e
}
func (w *Worker) process(ctx context.Context, t Task) {
	w.calendarMu.RLock()
	defer w.calendarMu.RUnlock()
	started := time.Now()
	work, cancel := context.WithTimeout(ctx, 4*time.Minute)
	defer cancel()
	c, e := (Repository{w.S}).Calendar(work)
	if e == nil && calendarTaskClosed(t, c) {
		_, err := w.S.DB.Exec(work, `UPDATE job_items SET state='completed',message='交易日曆確認休市，無須行情資料',finished_at=now(),lease_until=NULL WHERE id=$1 AND execution_id::text=$2 AND state='running' AND lease_until>now()`, t.ID, t.Execution)
		if err == nil {
			w.progress(ctx)
		}
		return
	}
	if e == nil && t.Dataset == "future_minute" && t.SavedRows > 0 && (t.RetryKind == "source_missing" || t.RetryKind == "publication") {
		if err := w.refreshTaskArchives(work, t, c, store.TaipeiNow()); err != nil {
			log.Printf("TX tick evidence %s: %v", t.Start, err)
		}
		var verified bool
		verified, e = w.finishVerifiedFutures(work, t, c, store.TaipeiNow())
		if e == nil && !verified {
			fetched, err := w.refreshHistoricalTX(work, t, c)
			if err != nil {
				log.Printf("historical TX tick evidence %s: %v", t.Start, err)
				var pe *provider.Error
				if errors.As(err, &pe) && (pe.QuotaWait() || pe.Kind == "auth" || pe.Kind == "profile_required" || pe.Kind == "authentication") {
					e = err
				}
			}
			if fetched {
				verified, e = w.finishVerifiedFutures(work, t, c, store.TaipeiNow())
			}
		}
		if e == nil && verified {
			w.progress(ctx)
			return
		}
	}
	var client *provider.Client
	if e == nil {
		client, e = w.client(work, false)
	}
	var rows []map[string]any
	if e == nil {
		endpoint, q := Query(t)
		rows, e = client.Request(work, endpoint, q)
	}
	if e == nil {
		_, e = w.save(work, t, rows, c)
	}
	if ctx.Err() != nil {
		return
	}
	if e != nil {
		state := "pending"
		delay := 30 * time.Minute
		if t.Attempt > 1 {
			delay = 60 * time.Minute
		}
		msg := "來源尚未發布或連線失敗，等待重試"
		retryKind := ""
		blocked := false
		var pe *provider.Error
		if errors.As(e, &pe) {
			switch pe.Kind {
			case "not_published":
				retryKind = "source_missing"
				msg = pe.Message
				delay = store.MissingDataRetry(t.Attempt)
			case "quota", "background_budget", "total_budget", "source_cooldown":
				blocked = true
				msg = "來源額度等待"
				if pe.RetryAfter > 0 {
					delay = pe.RetryAfter
				}
				if pe.Kind == "quota" {
					provider.BlockBudget(ctx, w.S, delay)
				}
			case "auth", "authentication", "subscription", "profile_required", "disabled":
				blocked = true
				msg = "來源授權待確認"
				delay = time.Hour
			}
		}
		if blocked {
			retryKind = t.RetryKind
			w.S.DB.Exec(ctx, `UPDATE job_items SET attempts=GREATEST(attempts-1,0) WHERE id=$1 AND execution_id=$2`, t.ID, t.Execution)
		}
		if !blocked && retryKind == "" && t.Attempt >= 3 {
			var scheduled bool
			if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_schedule_runs WHERE job_id=$1)`, t.Job).Scan(&scheduled); err != nil {
				log.Printf("market retry lookup: %v", err)
				return
			}
			if scheduled {
				retryKind = "source_missing"
				delay = store.MissingDataRetry(t.Attempt)
			} else {
				state = "failed"
			}
			msg = "重試後仍缺資料：來源尚未提供、格式異常或連線失敗"
		}
		_, _ = w.S.DB.Exec(ctx, `WITH changed AS (UPDATE job_items SET state=$3,message=$4,retry_kind=$6,lease_until=NULL,next_run=now()+$5::interval,finished_at=CASE WHEN $3='failed' THEN now() ELSE NULL END WHERE id=$1 AND execution_id=$2 AND state='running' AND lease_until>now() RETURNING id,job_id,attempts,row_count)
 INSERT INTO job_attempt_history(job_id,item_id,attempt,state,message,row_count) SELECT job_id,id,attempts,$3,$4,row_count FROM changed WHERE $6='source_missing' OR $3='failed'`, t.ID, t.Execution, state, msg, fmt.Sprintf("%f seconds", delay.Seconds()), retryKind)
		_, _ = w.S.DB.Exec(ctx, `INSERT INTO market_completeness(product,dataset,query_date,state,message) VALUES($1,$2,$3,$4,$5) ON CONFLICT(product,dataset,query_date) DO UPDATE SET state=excluded.state,message=excluded.message,checked_at=now()`, t.Product, t.Dataset, t.Start, state, msg)
		log.Printf("market import %s %s %s: %s", t.Product, t.Dataset, t.Start, msg)
	}
	_, _ = w.S.DB.Exec(ctx, `UPDATE job_items SET fetch_ms=$2 WHERE id=$1 AND execution_id=$3`, t.ID, time.Since(started).Milliseconds(), t.Execution)
	w.progress(ctx)
}
func calendarTaskClosed(t Task, c Calendar) bool {
	open, known := c[t.Start]
	if !known || open || t.Start != t.End {
		return false
	}
	switch t.Dataset {
	case "index_daily", "future_daily", "taiex_minute", "tpex_minute", activityDataset:
		return true
	case "future_minute":
		prior := Day(t.Start).AddDate(0, 0, -1).Format("2006-01-02")
		previousOpen, previousKnown := c[prior]
		return previousKnown && (!previousOpen || c[prior+":night_closed"])
	}
	return false
}

func (w *Worker) progress(ctx context.Context) {
	_, e := w.S.DB.Exec(ctx, `UPDATE jobs j SET total=q.total,done=q.done,failed=q.failed,next_run=COALESCE(q.next_run,now()),state=CASE WHEN q.done=q.total THEN CASE WHEN q.failed>0 THEN 'completed_with_errors' ELSE 'completed' END WHEN q.running>0 THEN 'running' WHEN q.next_run>now() THEN 'waiting' ELSE 'queued' END,message=CASE WHEN q.done=q.total AND q.failed>0 THEN '已處理，仍有來源缺漏' WHEN q.done=q.total THEN '指數／期貨資料已更新' WHEN q.running>0 THEN '正在匯入指數／期貨資料' ELSE '等待來源發布、限流或下一次重試' END,updated_at=now() FROM(SELECT job_id,count(*) total,count(*) FILTER(WHERE state IN ('completed','failed','superseded')) done,count(*) FILTER(WHERE state='failed') failed,count(*) FILTER(WHERE state='running' AND lease_until>now()) running,min(next_run) FILTER(WHERE state='pending') next_run FROM job_items WHERE job_id IN (SELECT id FROM jobs WHERE kind='market_data' AND state IN ('queued','waiting','running')) GROUP BY job_id)q WHERE j.id=q.job_id AND j.kind='market_data' AND j.state NOT IN ('paused','needs_input','completed','completed_with_errors')`)
	if e != nil {
		log.Printf("market progress: %v", e)
	}
}
func (w *Worker) Run(ctx context.Context) error {
	conn, e := w.S.DB.Acquire(ctx)
	if e != nil {
		return e
	}
	defer conn.Release()
	var locked bool
	if e = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(7712340,hashtext(current_schema()))`).Scan(&locked); e != nil {
		return e
	}
	if !locked {
		return fmt.Errorf("指數／期貨收集程序已在執行")
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock(7712340,hashtext(current_schema()))`)
	if e = w.syncCalendar(ctx, time.Now().In(Taipei)); e != nil {
		log.Printf("market calendar: %v", e)
	}
	if e = w.retireClosedCalendarTasks(ctx); e != nil {
		return e
	}
	if e = w.bootstrapActivity(ctx, time.Now().In(Taipei)); e != nil {
		return e
	}
	// Review stored sparse replies once with the new independent evidence. A
	// provider cooldown, a manual pause and a running lease are never advanced.
	if _, e = w.S.DB.Exec(ctx, `WITH first_run AS (INSERT INTO settings(key,value) VALUES('tx-outright-tick-review-v1','true') ON CONFLICT DO NOTHING RETURNING key)
    UPDATE job_items i SET next_run=least(i.next_run,now()) FROM jobs j WHERE j.id=i.job_id AND j.kind='market_data'
    AND j.state IN ('queued','waiting','running') AND i.dataset='future_minute' AND i.state='pending' AND i.row_count>0
    AND i.retry_kind IN ('source_missing','publication') AND i.message<>'來源額度等待' AND i.message<>'來源授權待確認' AND EXISTS(SELECT 1 FROM first_run)`); e != nil {
		return e
	}
	var wg sync.WaitGroup
	for n := 0; n < 4; n++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				t, e := w.claim(ctx)
				if e == nil {
					w.process(ctx, t)
					continue
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(2 * time.Second):
				}
			}
		}()
	}
	wg.Add(1)
	go func() { defer wg.Done(); w.collect(ctx) }()
	defer wg.Wait()
	for ctx.Err() == nil {
		if e = w.syncCalendar(ctx, time.Now().In(Taipei)); e != nil {
			log.Printf("market calendar: %v", e)
		}
		if e = w.schedule(ctx, time.Now().In(Taipei)); e != nil {
			log.Printf("market schedule: %v", e)
		}
		if e = w.recoverIntraday(ctx, time.Now().In(Taipei)); e != nil {
			log.Printf("market recovery: %v", e)
		}
		w.progress(ctx)
		w.r4Tick(ctx, time.Now().In(Taipei))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Minute):
		}
	}
	return nil
}
