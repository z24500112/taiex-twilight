package notify

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"slices"
	"sync"
	"time"

	"twstock/internal/marketcalendar"
	"twstock/internal/realtime"
	"twstock/internal/research"
	"twstock/internal/security"
	"twstock/internal/store"
	"twstock/internal/webpush"
)

// lockID keeps one notification worker per database.
const lockID = 7712369

// staleQuotes: a scan waits for the live quotes; older than this, the
// collector has stopped and a scan would judge a market that has moved on.
const staleQuotes = 90 * time.Second

// Worker scans the enabled rules at their minutes during the session.
type Worker struct {
	S      *store.Store
	Vault  *security.Vault
	Origin string
	// Sender pushes; Run makes it from the stored keys when it is nil.
	Sender *webpush.Sender
	// Messenger sends to Telegram and Discord; Run makes one when it is nil.
	Messenger *Messenger
	// Calendar keeps the days the market is closed beside the scans, when set.
	Calendar *marketcalendar.Keeper
	// Now is the clock, time.Now by default.
	Now func() time.Time
	// Parallel is how many stocks a scan loads at once.
	Parallel int

	// The day's loaders, by research.LiveLoadKey and symbol: each stock's
	// rows are read once a day for each kind of rule.
	day     string
	loaders map[string]*loaderSet

	arrivals arrivals
	// graded is the day whose 處置股推論 was computed from all of its figures.
	graded string
	flow   flowDays
}

type loaderSet struct {
	mu   sync.Mutex
	date string
	s    *store.Store
	by   map[string]*research.LiveLoader
}

func (l *loaderSet) get(symbol string) *research.LiveLoader {
	l.mu.Lock()
	defer l.mu.Unlock()
	if v, ok := l.by[symbol]; ok {
		return v
	}
	v := research.NewLiveLoader(l.s, symbol, l.date)
	l.by[symbol] = v
	return v
}

func (w *Worker) now() time.Time {
	if w.Now != nil {
		return w.Now()
	}
	return time.Now()
}

// Run scans until ctx ends.
func (w *Worker) Run(ctx context.Context) error {
	conn, err := w.S.DB.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	var locked bool
	if err = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1, hashtext(current_schema()))`, lockID).Scan(&locked); err != nil {
		return err
	}
	if !locked {
		return fmt.Errorf("通知掃描已在執行")
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1, hashtext(current_schema()))`, lockID)
	if w.Sender == nil {
		if w.Sender, err = NewSender(ctx, w.S, w.Vault, w.Origin); err != nil {
			return err
		}
	}
	if w.Messenger == nil {
		w.Messenger = &Messenger{Vault: w.Vault, Origin: w.Origin}
	}
	last := time.Time{}
	beat, pruned, linked := time.Time{}, time.Time{}, time.Time{}
	// Beside the scans: a slow push service does not hold up a minute's scan.
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.watchTasks(ctx)
	}()
	defer func() { <-done }()
	if w.Calendar != nil {
		kept := make(chan struct{})
		go func() {
			defer close(kept)
			w.Calendar.Run(ctx)
		}()
		defer func() { <-kept }()
	}
	for ctx.Err() == nil {
		now := w.now().In(realtime.Taipei)
		minute := now.Truncate(time.Minute)
		if !minute.Equal(last) {
			if !last.IsZero() && minute.Sub(last) > time.Minute && minute.Format(time.DateOnly) == last.Format(time.DateOnly) {
				w.skipped(ctx, last.Add(time.Minute), minute)
			}
			last = minute
			if _, err := w.Tick(ctx, now); err != nil && ctx.Err() == nil {
				log.Printf("notify: %v", err)
			}
		}
		if time.Since(beat) > 30*time.Second {
			beat = time.Now()
			if _, err := w.S.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('notify-worker',jsonb_build_object('parallel',$1::int))
				ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=now()`, w.parallel()); err != nil && ctx.Err() == nil {
				log.Printf("notify: %v", err)
			}
		}
		// A member may press the site bot's 開始 after leaving the page.
		if time.Since(linked) > time.Minute {
			linked = time.Now()
			if err := w.Messenger.ProcessUpdates(ctx, w.S); err != nil && ctx.Err() == nil {
				log.Printf("notify: telegram: %v", err)
			}
		}
		if time.Since(pruned) > time.Hour {
			pruned = time.Now()
			if err := Prune(ctx, w.S); err != nil && ctx.Err() == nil {
				log.Printf("notify: %v", err)
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
	return nil
}

// watchTasks tells members about their finished tasks, and starts the
// screenings that run by themselves, until ctx ends.
func (w *Worker) watchTasks(ctx context.Context) {
	deliver := func(ctx context.Context, d Delivery) (Delivery, error) {
		return Deliver(ctx, w.S, w.Sender, w.Messenger, d)
	}
	screened := time.Time{}
	for ctx.Err() == nil {
		if err := Started(ctx, w.S, deliver); err != nil && ctx.Err() == nil {
			log.Printf("notify: started tasks: %v", err)
		}
		if err := Tasks(ctx, w.S, deliver); err != nil && ctx.Err() == nil {
			log.Printf("notify: tasks: %v", err)
		}
		if err := AINotices(ctx, w.S, deliver); err != nil && ctx.Err() == nil {
			log.Printf("notify: AI 連線: %v", err)
		}
		if time.Since(screened) > 30*time.Second {
			screened = time.Now()
			if err := w.AutoScreens(ctx, w.now(), deliver); err != nil && ctx.Err() == nil {
				log.Printf("notify: self-started screenings: %v", err)
			}
			if err := w.Dispositions(ctx, w.now(), deliver); err != nil && ctx.Err() == nil {
				log.Printf("notify: 處置股推論: %v", err)
			}
			if err := w.Reminders(ctx, w.now(), deliver); err != nil && ctx.Err() == nil {
				log.Printf("notify: 個股提醒: %v", err)
			}
			if err := w.Closures(ctx, w.now(), deliver); err != nil && ctx.Err() == nil {
				log.Printf("notify: 股市休市: %v", err)
			}
			if err := w.IndustryStreaks(ctx, w.now(), deliver); err != nil && ctx.Err() == nil {
				log.Printf("notify: 產業連續流入: %v", err)
			}
			if err := w.Backups(ctx, w.now(), deliver); err != nil && ctx.Err() == nil {
				log.Printf("notify: 資料庫備份: %v", err)
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(5 * time.Second):
		}
	}
}

func (w *Worker) parallel() int {
	if w.Parallel > 0 {
		return w.Parallel
	}
	return 8
}

// Prune drops the hits and deliveries of more than 30 days ago.
func Prune(ctx context.Context, s *store.Store) error {
	if _, err := s.DB.Exec(ctx, `DELETE FROM notify_hits WHERE date < current_date - 30`); err != nil {
		return err
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM notify_deliveries WHERE date < current_date - 30`); err != nil {
		return err
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM notify_disposition WHERE date < current_date - 30`); err != nil {
		return err
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM closure_notices WHERE date < current_date - 30`); err != nil {
		return err
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM industry_flow_notices WHERE date < current_date - 30`); err != nil {
		return err
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM backup_runs r WHERE started_at < now() - interval '1 year' AND EXISTS(SELECT 1 FROM backup_runs n WHERE n.kind=r.kind AND n.state='done' AND n.id>r.id)`); err != nil {
		return err
	}
	// Longer than a task can still be found (taskWindow).
	_, err := s.DB.Exec(ctx, `DELETE FROM notify_tasks WHERE created_at < now() - interval '30 days'`)
	return err
}

// RuleScan is what one rule's scan did.
type RuleScan struct {
	Rule     int64
	Total    int
	Matched  int
	New      int
	Delivery int64
	Note     string
	Elapsed  time.Duration
}

// tradingDay: not a listed holiday, and a weekday or a weekend the calendar opens.
func tradingDay(ctx context.Context, s *store.Store, date string) (bool, error) {
	var open bool
	err := s.DB.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1::date)
 AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND market='all' AND NOT is_open)
 AND (EXTRACT(ISODOW FROM $1::date)<6 OR EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND is_open))`, date).Scan(&open)
	return open, err
}

// enabledRules are the enabled rules, oldest first.
func enabledRules(ctx context.Context, s *store.Store) ([]Rule, []time.Time, error) {
	rows, err := s.DB.Query(ctx, `SELECT id,user_id,name,definition,interval_minutes,start_time,end_time,title_template,body_template,channels,coalesce(last_scan_at,'1970-01-01T00:00:00Z'::timestamptz)
 FROM notify_rules r WHERE enabled AND EXISTS(SELECT 1 FROM users u WHERE u.id=r.user_id AND u.status='active') ORDER BY id`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	out, scanned := []Rule{}, []time.Time{}
	for rows.Next() {
		var r Rule
		var def, kinds []byte
		var at time.Time
		if err := rows.Scan(&r.ID, &r.UserID, &r.Name, &def, &r.Interval, &r.Start, &r.End, &r.Title, &r.Body, &kinds, &at); err != nil {
			return nil, nil, err
		}
		if err := json.Unmarshal(kinds, &r.Channels); err != nil {
			return nil, nil, err
		}
		if err := json.Unmarshal(def, &r.Definition); err != nil {
			return nil, nil, err
		}
		r.Enabled = true
		out = append(out, r)
		scanned = append(scanned, at)
	}
	return out, scanned, rows.Err()
}

// skipped notes the rules due in the minutes from..to (to excluded) that a
// long scan let pass.
func (w *Worker) skipped(ctx context.Context, from, to time.Time) {
	rules, _, err := enabledRules(ctx, w.S)
	if err != nil {
		return
	}
	for t := from; t.Before(to); t = t.Add(time.Minute) {
		m := t.Hour()*60 + t.Minute()
		for _, r := range rules {
			if r.Due(m) {
				log.Printf("notify: rule %d skipped %s: the previous scan was still running", r.ID, t.Format("15:04"))
				w.S.DB.Exec(ctx, `UPDATE notify_rules SET last_scan_note=$2 WHERE id=$1`, r.ID, "上一輪掃描尚未完成，略過 "+t.Format("15:04"))
			}
		}
	}
}

// Tick scans the rules due at now's minute.
func (w *Worker) Tick(ctx context.Context, now time.Time) ([]RuleScan, error) {
	now = now.In(realtime.Taipei)
	date := now.Format(time.DateOnly)
	m := now.Hour()*60 + now.Minute()
	if m < SessionOpen || m > SessionClose {
		return nil, nil
	}
	open, err := tradingDay(ctx, w.S, date)
	if err != nil || !open {
		return nil, err
	}
	rules, scanned, err := enabledRules(ctx, w.S)
	if err != nil {
		return nil, err
	}
	if w.day != date {
		w.day, w.loaders = date, map[string]*loaderSet{}
	}
	keys := map[string]bool{}
	due := []Rule{}
	minute := now.Truncate(time.Minute)
	for i, r := range rules {
		keys[research.LiveLoadKey(r.Definition)] = true
		if r.Due(m) && scanned[i].Before(minute) {
			due = append(due, r)
		}
	}
	// Rows no enabled rule reads any more are let go.
	for key := range w.loaders {
		if !keys[key] {
			delete(w.loaders, key)
		}
	}
	if len(due) == 0 {
		return nil, nil
	}
	live, err := research.ReadIntradayLive(ctx, w.S.DB, date)
	if err != nil {
		return nil, err
	}
	if live.Time.IsZero() || now.Sub(live.Time) > staleQuotes {
		note := "即時報價暫停，略過 " + now.Format("15:04")
		if !live.Time.IsZero() {
			note += "（最後報價 " + live.Time.In(realtime.Taipei).Format("15:04:05") + "）"
		}
		out := []RuleScan{}
		for _, r := range due {
			w.S.DB.Exec(ctx, `UPDATE notify_rules SET last_scan_at=$2,last_scan_note=$3 WHERE id=$1`, r.ID, now, note)
			out = append(out, RuleScan{Rule: r.ID, Note: note})
		}
		return out, nil
	}
	var days []string
	for _, r := range due {
		if len(research.IntradayOperands(r.Definition)) > 0 {
			if days, err = research.IntradayTradingDays(ctx, w.S.DB, date, date); err != nil {
				return nil, err
			}
			break
		}
	}
	out := []RuleScan{}
	for _, r := range due {
		if ctx.Err() != nil {
			break
		}
		scan, err := w.scanRule(ctx, r, date, live, days, now)
		if err != nil {
			scan.Note = "掃描失敗：" + err.Error()
			log.Printf("notify: rule %d: %v", r.ID, err)
		}
		w.S.DB.Exec(ctx, `UPDATE notify_rules SET last_scan_at=$2,last_data_at=$3,last_scan_ms=$4,last_scan_total=$5,last_scan_matched=$6,last_scan_note=$7 WHERE id=$1`,
			r.ID, now, live.Time, scan.Elapsed.Milliseconds(), scan.Total, scan.Matched, scan.Note)
		out = append(out, scan)
	}
	return out, nil
}

func (w *Worker) loadersFor(key, date string) *loaderSet {
	if w.loaders == nil {
		w.loaders = map[string]*loaderSet{}
	}
	set, ok := w.loaders[key]
	if !ok {
		set = &loaderSet{date: date, s: w.S, by: map[string]*research.LiveLoader{}}
		w.loaders[key] = set
	}
	return set
}

func number(v any) *float64 {
	if f, ok := v.(float64); ok {
		return &f
	}
	return nil
}

// scanRule judges r on its scope and pushes the stocks that newly match.
func (w *Worker) scanRule(ctx context.Context, r Rule, date string, live *research.IntradayLive, days []string, now time.Time) (RuleScan, error) {
	started := time.Now()
	scan := RuleScan{Rule: r.ID}
	defer func() { scan.Elapsed = time.Since(started) }()
	universe, err := research.ScreenUniverse(ctx, w.S.DB, r.Definition, date, r.UserID, nil)
	if err != nil {
		return scan, err
	}
	scan.Total = len(universe)
	set := w.loadersFor(research.LiveLoadKey(r.Definition), date)
	loadDef := r.Definition.Live().Research()
	operands := research.IntradayOperands(r.Definition)
	jobs := make(chan research.Instrument)
	var mu sync.Mutex
	hits := []Hit{}
	failed := 0
	var firstErr error
	var wg sync.WaitGroup
	for range w.parallel() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for inst := range jobs {
				hit, matched, err := w.judge(ctx, r, set.get(inst.Symbol), loadDef, inst, date, live, days, operands)
				mu.Lock()
				if err != nil {
					failed++
					if firstErr == nil {
						firstErr = err
					}
				} else if matched {
					hits = append(hits, hit)
				}
				mu.Unlock()
			}
		}()
	}
	for _, inst := range universe {
		if ctx.Err() != nil {
			break
		}
		jobs <- inst
	}
	close(jobs)
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return scan, err
	}
	scan.Matched = len(hits)
	if failed > 0 {
		scan.Note = fmt.Sprintf("%d 檔讀取失敗：%v", failed, firstErr)
	}
	sortHits(hits, r.Definition.Descending)
	fresh, err := w.record(ctx, r, date, live.Time, hits)
	if err != nil {
		return scan, err
	}
	scan.New = len(fresh)
	if len(fresh) == 0 {
		return scan, nil
	}
	msg := Message{Rule: r.Name, Time: live.Time.In(realtime.Taipei), Hits: fresh}
	id := r.ID
	d, err := Deliver(ctx, w.S, w.Sender, w.Messenger, Delivery{UserID: r.UserID, RuleID: &id, RuleName: r.Name, Date: date, DataAt: live.Time, Hits: fresh,
		Title: Render(r.Title, msg), Body: Render(r.Body, msg), Kinds: r.Channels})
	scan.Delivery = d.ID
	if d.ID != 0 {
		symbols := []string{}
		for _, h := range fresh {
			symbols = append(symbols, h.Symbol)
		}
		if _, e := w.S.DB.Exec(ctx, `UPDATE notify_hits SET delivery_id=$1 WHERE rule_id=$2 AND date=$3::date AND symbol=ANY($4)`, d.ID, r.ID, date, symbols); e != nil && err == nil {
			err = e
		}
	}
	return scan, err
}

// judge loads one stock with today's quote and judges r on it.
func (w *Worker) judge(ctx context.Context, r Rule, loader *research.LiveLoader, loadDef research.Definition, inst research.Instrument, date string, live *research.IntradayLive, days []string, operands []research.Operand) (Hit, bool, error) {
	var quote *realtime.Quote
	if q, ok := live.Quotes[inst.Symbol]; ok {
		quote = &q
	}
	input, err := loader.Load(ctx, loadDef, inst, quote)
	if err != nil {
		return Hit{}, false, err
	}
	var values map[string]any
	var info map[string]research.ChipFieldInfo
	if len(operands) > 0 {
		v, in, err := research.LoadIntraday(ctx, w.S.DB, inst.Symbol, []string{date}, days, operands, live)
		if err != nil {
			return Hit{}, false, err
		}
		values, info = v[date], in[date]
	}
	result := research.LiveEvaluate(r.Definition, input, date, values, info)
	if result["status"] != "matched" {
		return Hit{}, false, nil
	}
	hit := Hit{Symbol: inst.Symbol, Name: inst.Name, Close: number(result["close"]), ChangeRate: number(result["change_rate"]), Sort: number(result["sort_value"])}
	if operands, ok := result["operands"].([]map[string]any); ok {
		for _, o := range operands {
			hit.Operands = append(hit.Operands, map[string]any{"operand": o["operand"], "value": o["value"], "unit": o["unit"]})
		}
	}
	return hit, true, nil
}

// sortHits orders the stocks by the rule's sort, unknown values last, then by symbol.
func sortHits(hits []Hit, descending bool) {
	slices.SortStableFunc(hits, func(a, b Hit) int {
		switch {
		case a.Sort == nil && b.Sort == nil:
			return cmp.Compare(a.Symbol, b.Symbol)
		case a.Sort == nil:
			return 1
		case b.Sort == nil:
			return -1
		}
		c := cmp.Compare(*a.Sort, *b.Sort)
		if descending {
			c = -c
		}
		if c == 0 {
			return cmp.Compare(a.Symbol, b.Symbol)
		}
		return c
	})
}

// record stores the day's hits and returns those not told about before today.
func (w *Worker) record(ctx context.Context, r Rule, date string, dataAt time.Time, hits []Hit) ([]Hit, error) {
	if len(hits) == 0 {
		return nil, nil
	}
	tx, err := w.S.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	fresh := []Hit{}
	for _, h := range hits {
		values, _ := json.Marshal(h)
		tag, err := tx.Exec(ctx, `INSERT INTO notify_hits(rule_id,date,symbol,name,data_at,values) VALUES($1,$2::date,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, r.ID, date, h.Symbol, h.Name, dataAt, values)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() == 1 {
			fresh = append(fresh, h)
		}
	}
	return fresh, tx.Commit(ctx)
}

// Measure times a whole scan of d on date's live quotes without recording
// or pushing anything: the first pass reads each stock's rows, the second
// reuses them as a day's later scans do (twstock notify-measure).
func Measure(ctx context.Context, s *store.Store, d research.ScreenDefinition, date string, parallel int) ([2]time.Duration, int, int, error) {
	w := &Worker{S: s, Parallel: parallel}
	live, err := research.ReadIntradayLive(ctx, s.DB, date)
	if err != nil {
		return [2]time.Duration{}, 0, 0, err
	}
	var days []string
	if len(research.IntradayOperands(d)) > 0 {
		if days, err = research.IntradayTradingDays(ctx, s.DB, date, date); err != nil {
			return [2]time.Duration{}, 0, 0, err
		}
	}
	universe, err := research.ScreenUniverse(ctx, s.DB, d, date, 0, nil)
	if err != nil {
		return [2]time.Duration{}, 0, 0, err
	}
	r := Rule{Definition: d}
	set := w.loadersFor(research.LiveLoadKey(d), date)
	loadDef := d.Live().Research()
	operands := research.IntradayOperands(d)
	var took [2]time.Duration
	matched := 0
	for pass := range took {
		started := time.Now()
		jobs := make(chan research.Instrument)
		var mu sync.Mutex
		var firstErr error
		matched = 0
		var wg sync.WaitGroup
		for range w.parallel() {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for inst := range jobs {
					_, ok, err := w.judge(ctx, r, set.get(inst.Symbol), loadDef, inst, date, live, days, operands)
					mu.Lock()
					if err != nil && firstErr == nil {
						firstErr = err
					} else if ok {
						matched++
					}
					mu.Unlock()
				}
			}()
		}
		for _, inst := range universe {
			jobs <- inst
		}
		close(jobs)
		wg.Wait()
		if firstErr != nil {
			return took, len(universe), matched, firstErr
		}
		took[pass] = time.Since(started)
	}
	return took, len(universe), matched, nil
}
