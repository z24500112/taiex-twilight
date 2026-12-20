package pinenotify

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"
	"twstock/internal/mailer"
	"twstock/internal/pinescreen"
	"twstock/internal/store"
)

func testStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("twstock_notify_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(dsn)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	s, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.DB.Close(); admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return s
}

const (
	day    = "2026-12-04"
	before = "2026-12-03"
	script = "//@version=6\nindicator(\"通知\", overlay=true)\nif close > open\n    label.new(bar_index, high, \"帶量主攻\")"
)

var (
	dayBar    = time.Date(2026, 12, 4, 1, 0, 0, 0, time.UTC).UnixMilli()
	beforeBar = time.Date(2026, 12, 3, 1, 0, 0, 0, time.UTC).UnixMilli()
)

type fixture struct {
	t     *testing.T
	s     *store.Store
	owner int64
}

func (f fixture) sql(query string, args ...any) {
	f.t.Helper()
	if _, err := f.s.DB.Exec(context.Background(), query, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f fixture) value(query string, args ...any) any {
	f.t.Helper()
	var v any
	if err := f.s.DB.QueryRow(context.Background(), query, args...).Scan(&v); err != nil {
		f.t.Fatal(err)
	}
	return v
}

// Four listed stocks and an ETF, with prices on two trading days.
func setup(t *testing.T) fixture {
	f := fixture{t: t, s: testStore(t)}
	if err := f.s.DB.QueryRow(context.Background(), `INSERT INTO users(username,display_name,password_hash,status) VALUES('notify','通知會員',' ','active') RETURNING id`).Scan(&f.owner); err != nil {
		t.Fatal(err)
	}
	f.sql(`INSERT INTO instruments(symbol,name,market,kind,industry,listed_on) VALUES
		('2330','台積電','twse','stock','半導體業','2000-01-01'),('2317','鴻海','twse','stock','其他電子業','2000-01-01'),
		('3008','大立光','twse','stock','光電業','2002-01-01'),('6488','環球晶','tpex','stock','半導體業','2015-01-01'),
		('0050','元大台灣50','twse','etf','','2003-01-01')`)
	f.sql(`INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT i.symbol,d::date,100,103,99,102,5000000,510000000,2,i.market,'fixture',1 FROM instruments i, (VALUES($1),($2)) days(d)`, before, day)
	return f
}

type ruleOptions struct {
	name, trigger, armed string
	markers              []string
	universe             Universe
	enabled, all, quiet  bool
	owner                int64
}

func (f fixture) rule(o ruleOptions) int64 {
	f.t.Helper()
	if o.name == "" {
		o.name = "墓盤"
	}
	if o.trigger == "" {
		o.trigger = "prices"
	}
	if o.universe.Markets == nil {
		o.universe = Universe{Markets: []string{"twse", "tpex"}}
	}
	if o.markers == nil {
		o.markers = []string{"帶量主攻", "爆量停利"}
	}
	if o.owner == 0 {
		o.owner = f.owner
	}
	var armed *string
	if o.armed != "" {
		armed = &o.armed
	}
	var id int64
	err := f.s.DB.QueryRow(context.Background(), `INSERT INTO pine_notify_rules(user_id,name,source,universe,markers,notify_all,trigger_mode,send_empty,enabled,armed_at,analysis_state)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,'done') RETURNING id`, o.owner, o.name, script, o.universe, o.markers, o.all, o.trigger, !o.quiet, o.enabled, armed).Scan(&id)
	if err != nil {
		f.t.Fatal(err)
	}
	return id
}

// run queues a calculation of a rule as the planner or the page would.
func (f fixture) run(rule int64, origin string, mail bool, sample int) int64 {
	f.t.Helper()
	var id int64
	err := f.s.DB.QueryRow(context.Background(), `INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,name,source,bars,universe,markers,notify_all,send_mail,send_empty,sample)
		SELECT id,user_id,$2::date,$3,name,source,bars,universe,markers,notify_all,$4,send_empty,$5 FROM pine_notify_rules WHERE id=$1 RETURNING id`, rule, day, origin, mail, sample).Scan(&id)
	if err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f fixture) load(id int64) Run {
	f.t.Helper()
	run, err := LoadRun(context.Background(), f.s.DB, id)
	if err != nil {
		f.t.Fatal(err)
	}
	return run
}

// runner stands in for a Pine host: each stock has a result or an error.
type runner struct {
	mu       sync.Mutex
	jobs     []pinescreen.Job
	results  map[string]pinescreen.Result
	failures map[string]error
	onRun    func(symbol string)
	analysis pinescreen.Analysis
	broken   error
	sources  []string
	runtime  string
}

func (r *runner) Run(ctx context.Context, job pinescreen.Job, read pinescreen.Reader) (pinescreen.Result, error) {
	r.mu.Lock()
	r.jobs = append(r.jobs, job)
	result, found := r.results[job.Symbol]
	failure := r.failures[job.Symbol]
	hook := r.onRun
	r.mu.Unlock()
	if hook != nil {
		hook(job.Symbol)
	}
	if read == nil {
		return pinescreen.Result{}, errors.New("no reader")
	}
	if failure != nil {
		return pinescreen.Result{}, failure
	}
	if !found {
		result = pinescreen.Result{Time: dayBar, Bars: 500}
	}
	result.MS = 12
	return result, ctx.Err()
}

func (r *runner) Analyze(ctx context.Context, source string, read pinescreen.Reader) (pinescreen.Analysis, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sources = append(r.sources, source)
	if r.onRun != nil {
		r.onRun("")
	}
	return r.analysis, r.broken
}

func (r *runner) Runtime() string { return r.runtime }

func (r *runner) symbols() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []string{}
	for _, job := range r.jobs {
		out = append(out, job.Symbol)
	}
	slices.Sort(out)
	return out
}

type letter struct {
	owner       int64
	title, body string
	files       []mailer.Attachment
}

type postbox struct {
	mu      sync.Mutex
	letters []letter
	err     error
}

func (p *postbox) send(_ context.Context, owner int64, title, body string, files []mailer.Attachment) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.err != nil {
		return "", p.err
	}
	p.letters = append(p.letters, letter{owner, title, body, files})
	return "member@example.com", nil
}

func (f fixture) worker(batch []Runner, quick Runner, box *postbox) *Worker {
	return &Worker{S: f.s, Batch: batch, Quick: quick, Mail: box.send,
		Read: func(ctx context.Context, owner int64) (pinescreen.Reader, error) {
			var active bool
			if err := f.s.DB.QueryRow(ctx, `SELECT status='active' FROM users WHERE id=$1`, owner).Scan(&active); err != nil || !active {
				return nil, errors.New("通知的帳號已停用")
			}
			return func(context.Context, string) (int, []byte) { return 200, []byte(`{}`) }, nil
		}}
}

func label(texts ...string) []pinescreen.Label {
	out := []pinescreen.Label{}
	for _, text := range texts {
		out = append(out, pinescreen.Label{Text: text, XLoc: "bar_index", X: 499})
	}
	return out
}

func TestPlanQueuesEachDueNotificationOnceForItsTradingDay(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	plan := func(want int) {
		t.Helper()
		if n, err := Plan(ctx, f.s); err != nil || n != want {
			t.Fatalf("planned %d, want %d: %v", n, want, err)
		}
	}
	prices := f.rule(ruleOptions{name: "價量", enabled: true, armed: day + " 17:00+08", markers: []string{"進多"}})
	whole := f.rule(ruleOptions{name: "籌碼", enabled: true, armed: day + " 17:00+08", trigger: "postclose"})
	late := f.rule(ruleOptions{name: "晚啟用", enabled: true, armed: day + " 18:00+08"})
	f.rule(ruleOptions{name: "停用", armed: day + " 17:00+08"})
	var other int64
	if err := f.s.DB.QueryRow(ctx, `INSERT INTO users(username,display_name,password_hash,status) VALUES('gone','停用會員',' ','suspended') RETURNING id`).Scan(&other); err != nil {
		t.Fatal(err)
	}
	f.rule(ruleOptions{name: "停用會員的", enabled: true, armed: day + " 17:00+08", owner: other})
	// The day's prices are in the table, but nothing says the import is over.
	plan(0)
	f.sql(`INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state,finished_at) VALUES('TaiwanStockPrice',$1,$2,'running',NULL)`, day, day+" 17:40+08")
	plan(0)
	f.sql(`UPDATE dataset_schedule_runs SET state='completed',finished_at=$2 WHERE target_date=$1`, day, day+" 17:41+08")
	// The price import ended after 17:00 and before 18:00.
	plan(1)
	plan(0)
	var name, source, origin string
	var markers []string
	var mail bool
	if err := f.s.DB.QueryRow(ctx, `SELECT name,source,origin,markers,send_mail FROM pine_notify_runs WHERE rule_id=$1 AND trading_date=$2`, prices, day).Scan(&name, &source, &origin, &markers, &mail); err != nil {
		t.Fatal(err)
	}
	if name != "價量" || source != script || origin != "schedule" || !slices.Equal(markers, []string{"進多"}) || !mail {
		t.Fatal(name, origin, markers, mail)
	}
	// A weekend's after-hours day ends without prices: the trading day stays the same.
	f.sql(`INSERT INTO postclose_days(day,starts_at,finished_at) VALUES('2026-12-05','2026-12-05 14:00+08','2026-12-05 22:30+08')`)
	plan(0)
	f.sql(`INSERT INTO postclose_days(day,starts_at,finished_at) VALUES($1,$2,$3)`, day, day+" 14:00+08", day+" 23:42+08")
	plan(1)
	if f.value(`SELECT count(*) FROM pine_notify_runs WHERE rule_id=$1`, whole) != int64(1) || f.value(`SELECT count(*) FROM pine_notify_runs WHERE rule_id=$1`, late) != int64(0) {
		t.Fatal("the whole-day notification did not wait for the day, or the late one ran")
	}
	// A manual run of the same day does not stand in for the scheduled one, nor block it.
	f.run(late, "manual", false, 0)
	plan(0)

	// The next trading day: an import that has only begun is not the day.
	next := "2026-12-07"
	f.sql(`INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) VALUES('2330',$1,100,103,99,102,1,1,0,'twse','fixture',1)`, next)
	f.sql(`INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state,finished_at) VALUES('TaiwanStockPrice',$1,$2,'completed',$2)`, next, next+" 17:41+08")
	plan(0)
	f.sql(`INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
		SELECT symbol,$1::date,100,103,99,102,1,1,0,market,'fixture',1 FROM instruments WHERE symbol<>'2330'`, next)
	// The two price notifications; the whole-day one waits for its day's end.
	plan(2)
	plan(0)
	// Without a price schedule the after-hours day's end stands for the import.
	f.sql(`DELETE FROM pine_notify_runs`)
	f.sql(`DELETE FROM dataset_schedule_runs`)
	plan(0)
	f.sql(`INSERT INTO postclose_days(day,starts_at,finished_at) VALUES($1,$2,$3)`, next, next+" 14:00+08", next+" 23:40+08")
	plan(3)
}

// A notification also waits for the day's minutes: the after-close audit with
// the day's prices, and no gap still waiting for or in its download. A gap
// whose source came back empty is not waited for, nor anything after 22:00.
func TestPlanWaitsForTheDaysMinutes(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	at := func(clock string) time.Time { v, _ := time.Parse(time.RFC3339, day+"T"+clock+":00+08:00"); return v }
	plan := func(now string, want int) {
		t.Helper()
		if n, err := PlanAt(ctx, f.s, at(now)); err != nil || n != want {
			t.Fatalf("at %s planned %d, want %d: %v", now, n, want, err)
		}
	}
	f.rule(ruleOptions{name: "價量", enabled: true, armed: day + " 17:00+08"})
	f.sql(`INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,state,finished_at) VALUES('TaiwanStockPrice',$1,$2,'completed',$2)`, day, day+" 17:41+08")
	// The prices are in, but the minutes have not been audited.
	plan("17:45", 0)
	f.sql(`INSERT INTO settings(key,value) VALUES('stock-session-audit:'||$1::text,'{"priced":true}')`, day)
	f.sql(`INSERT INTO intraday_recovery(kind,symbol,contract,session,trading_date,query_date,dataset,gap_start,gap_end,due_at,state)
 VALUES('stock','2330','','regular',$1,$1,'TaiwanStockKBar',$2,$3,$4,'recovering'),('stock','2317','','regular',$1,$1,'TaiwanStockKBar',$2,$3,$4,'source_missing')`,
		day, day+" 09:00+08", day+" 09:05+08", day+" 16:00+08")
	plan("17:50", 0)
	// The source came back empty: the next attempt is not waited for.
	f.sql(`UPDATE intraday_recovery SET state='waiting_retry' WHERE symbol='2330'`)
	plan("17:55", 1)
	// A download that never finishes stops holding the day back at 22:00.
	f.sql(`DELETE FROM pine_notify_runs`)
	f.sql(`UPDATE intraday_recovery SET state='queued' WHERE symbol='2330'`)
	plan("21:59", 0)
	plan("22:00", 1)
}

func TestWorkerCalculatesAScopeAndMailsItsWorkbook(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	id := f.run(f.rule(ruleOptions{}), "schedule", true, 0)
	results := map[string]pinescreen.Result{
		"2330": {Time: dayBar, Labels: label("【綜合】進多\n帶量主攻", "90過熱"), Requests: []pinescreen.Request{{Symbol: "TWSE:2330", Timeframe: "1", Rows: 0}, {Symbol: "TWSE:2330", Timeframe: "1D", Rows: 500}}},
		"2317": {Time: dayBar, Labels: []pinescreen.Label{{Text: "爆量停利", Tooltip: "高檔爆量"}}},
		// Suspended: its last bar is the day before.
		"3008": {Time: beforeBar, Labels: label("帶量主攻")},
		"6488": {Error: "第 9 行：未定義的識別字"},
	}
	first, second := &runner{results: results, runtime: "runtime-sha"}, &runner{results: results}
	box := &postbox{}
	w := f.worker([]Runner{first, second}, &runner{}, box)
	// A whole scope is not the quick runner's.
	if worked, err := w.QuickStep(ctx); worked || err != nil {
		t.Fatal(worked, err)
	}
	if worked, err := w.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	run := f.load(id)
	if run.State != "completed" || run.Total != 4 || run.Done != 4 || run.Hits != 2 || run.Errors != 1 || run.Runtime != "runtime-sha" || run.MailState != "pending" ||
		run.StartedAt == nil || run.CompletedAt == nil || len(run.Symbols) != 4 {
		t.Fatalf("%+v", run)
	}
	// Both runners shared the stocks; the ETF is outside the scope.
	if got := append(first.symbols(), second.symbols()...); len(got) != 4 || slices.Contains(got, "0050") {
		t.Fatalf("%q", got)
	}
	job := append(first.jobs, second.jobs...)[0]
	// A stock may take longer than the stock page allows one chart.
	if job.Source != script || job.Timeframe != "1D" || job.Date != day || job.Bars != 500 || !job.Labels || job.Limit != StockSeconds || StockSeconds <= 120 {
		t.Fatalf("%+v", job)
	}
	rows, err := LoadRows(ctx, f.s.DB, run)
	if err != nil || len(rows) != 4 {
		t.Fatal(rows, err)
	}
	by := map[string]Row{}
	for _, row := range rows {
		by[row.Symbol] = row
	}
	if r := by["2330"]; r.Status != "ok" || !slices.Equal(r.Matched, []string{"帶量主攻"}) || len(r.Texts) != 2 || !slices.Equal(r.Notes.MissingMinutes, []string{"1"}) ||
		r.Name != "台積電" || r.Industry != "半導體業" || r.Close == nil || *r.Close != 102 || *r.Change != 2 || *r.Volume != 5000000 {
		t.Fatalf("%+v", r)
	}
	if r := by["2317"]; !slices.Equal(r.Matched, []string{"爆量停利"}) || r.Texts[0].Tooltip != "高檔爆量" {
		t.Fatalf("%+v", r)
	}
	if r := by["3008"]; r.Status != "stale" || len(r.Matched) != 0 || len(r.Texts) != 0 {
		t.Fatalf("%+v", r)
	}
	if r := by["6488"]; r.Status != "error" || r.Error != "第 9 行：未定義的識別字" || r.Market != "tpex" {
		t.Fatalf("%+v", r)
	}
	if worked, err := w.BatchStep(ctx); worked || err != nil {
		t.Fatal(worked, err)
	}

	if worked, err := w.MailStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if len(box.letters) != 1 {
		t.Fatal(len(box.letters))
	}
	sent := box.letters[0]
	// The mail outlines the run; the stocks themselves are in the workbook.
	if sent.owner != f.owner || sent.title != "Pine 腳本通知｜墓盤｜2026-12-04：2 檔符合" ||
		sent.body != "「墓盤」2026-12-04 日 K 計算完成。\n\n範圍 4 檔，2 檔符合。\n出現最多的標記文字：爆量停利 1 檔、帶量主攻 1 檔。\n另有 1 檔執行失敗、1 檔沒有當日 K 棒、1 檔缺分鐘 K。\n\n完整清單請看附件 Excel。" ||
		strings.Contains(sent.body, "台積電") || len(sent.files) != 1 || sent.files[0].Name != fmt.Sprintf("pine-notify-20261204-%d.xlsx", run.RuleID) ||
		sent.files[0].Type != WorkbookType {
		t.Fatalf("%+v", sent)
	}
	book, err := excelize.OpenReader(bytes.NewReader(sent.files[0].Data))
	if err != nil {
		t.Fatal(err)
	}
	listed, _ := book.GetRows("通知清單")
	book.Close()
	if len(listed) != 3 || listed[1][0] != "2317" || listed[2][0] != "2330" || listed[2][4] != "102" {
		t.Fatalf("%q", listed)
	}
	run = f.load(id)
	if run.MailState != "sent" || run.MailAttempts != 1 || f.value(`SELECT mailed_to FROM pine_notify_runs WHERE id=$1`, id) != "member@example.com" {
		t.Fatalf("%+v", run)
	}
	// Mailed once.
	if worked, err := w.MailStep(ctx); worked || err != nil || len(box.letters) != 1 {
		t.Fatal(worked, err, len(box.letters))
	}
}

func TestARunGoesOnWhereItStoppedAndATrialTakesTheFirstStocks(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	rule := f.rule(ruleOptions{universe: Universe{Markets: []string{"twse", "tpex"}, IncludeETF: true, Symbols: []string{"2330", "2317", "6488", "0050", "9999"}}})
	id := f.run(rule, "manual", false, 0)
	// The worker stopped after two stocks: the scope was resolved and they are kept.
	f.sql(`UPDATE pine_notify_runs SET symbols=$2,total=5,done=2,hits=1 WHERE id=$1`, id,
		[]Target{{"0050", "元大台灣50", "twse"}, {"2317", "鴻海", "twse"}, {"2330", "台積電", "twse"}, {"6488", "環球晶", "tpex"}, {"9999", "9999", "unknown"}})
	f.sql(`INSERT INTO pine_notify_results(run_id,symbol,name,market,status,matched) VALUES($1,'0050','元大台灣50','twse','ok','{}'),($1,'2317','鴻海','twse','ok','{帶量主攻}')`, id)
	host := &runner{results: map[string]pinescreen.Result{"2330": {Time: dayBar, Labels: label("帶量主攻")}}}
	w := f.worker([]Runner{host}, &runner{}, &postbox{})
	if worked, err := w.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	// A symbol that names no stock is not calculated.
	if got := host.symbols(); !slices.Equal(got, []string{"2330", "6488"}) {
		t.Fatalf("%q", got)
	}
	run := f.load(id)
	if run.State != "completed" || run.Done != 5 || run.Hits != 2 || run.Errors != 1 || run.MailState != "skipped" {
		t.Fatalf("%+v", run)
	}
	if f.value(`SELECT error FROM pine_notify_results WHERE run_id=$1 AND symbol='9999'`, id) != "查無此股票" {
		t.Fatal("unknown symbol")
	}

	// A trial is the quick runner's, which a whole scope never holds up, and
	// with the shared runners free it calculates as many stocks at once as a
	// scope does: each runner waits here until the other has started. It stops
	// at its number of stocks.
	trial := f.run(rule, "manual", false, 2)
	var gate sync.WaitGroup
	gate.Add(2)
	together := make(chan struct{})
	go func() { gate.Wait(); close(together) }()
	meet := func(string) {
		gate.Done()
		select {
		case <-together:
		case <-time.After(5 * time.Second):
		}
	}
	quick, shared := &runner{onRun: meet}, &runner{onRun: meet}
	w = f.worker([]Runner{shared}, quick, &postbox{})
	if worked, err := w.BatchStep(ctx); worked || err != nil {
		t.Fatal(worked, err)
	}
	began := time.Now()
	if worked, err := w.QuickStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	both := slices.Sorted(slices.Values(slices.Concat(quick.symbols(), shared.symbols())))
	if run = f.load(trial); run.State != "completed" || run.Total != 2 || run.Done != 2 || !slices.Equal(both, []string{"0050", "2317"}) ||
		len(quick.symbols()) != 1 || len(shared.symbols()) != 1 || time.Since(began) > 4*time.Second {
		t.Fatalf("%+v %q %q %v", run, quick.symbols(), shared.symbols(), time.Since(began))
	}
}

// A scope going on does not hold up a trial: the trial has the quick runner,
// and both take the shared runners in turn, one stock at a time.
func TestATrialGoesOnBesideAScope(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	f.sql(`INSERT INTO instruments(symbol,name,market,kind,listed_on) SELECT (1101+n)::text,'水泥'||n,'twse','stock','2000-01-01' FROM generate_series(0,5) n`)
	rule := f.rule(ruleOptions{universe: Universe{Markets: []string{"twse"}}})
	scope := f.run(rule, "manual", false, 0)
	trial := f.run(rule, "manual", false, 2)
	// The scope holds the shared runner, and its stocks wait until the trial is done.
	release, started := make(chan struct{}), make(chan struct{}, 64)
	shared := &runner{onRun: func(string) { started <- struct{}{}; <-release }}
	quick := &runner{}
	w := f.worker([]Runner{shared}, quick, &postbox{})
	scoped := make(chan error, 1)
	go func() { _, err := w.BatchStep(ctx); scoped <- err }()
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("the scope did not start")
	}
	if worked, err := w.QuickStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if run := f.load(trial); run.State != "completed" || run.Done != 2 || len(quick.symbols()) != 2 {
		t.Fatalf("%+v %q", run, quick.symbols())
	}
	close(release)
	if err := <-scoped; err != nil {
		t.Fatal(err)
	}
	if run := f.load(scope); run.State != "completed" || run.Done != run.Total || run.Total < 6 {
		t.Fatalf("%+v", run)
	}
}

func TestARunIsCancelledOrFailsAsAWhole(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	f.sql(`INSERT INTO instruments(symbol,name,market,kind,listed_on) SELECT (1101+n)::text,'水泥'||n,'twse','stock','2000-01-01' FROM generate_series(0,5) n`)
	rule := f.rule(ruleOptions{universe: Universe{Markets: []string{"twse"}}})
	box := &postbox{}

	// Cancelled from the page while the second stock is calculated.
	cancelled := f.run(rule, "manual", true, 0)
	host := &runner{}
	host.onRun = func(string) {
		if len(host.jobs) == 2 {
			f.sql(`UPDATE pine_notify_runs SET state='cancelled',completed_at=now() WHERE id=$1`, cancelled)
		}
	}
	w := f.worker([]Runner{host}, &runner{}, box)
	if worked, err := w.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if run := f.load(cancelled); run.State != "cancelled" || run.Done != 1 || len(host.jobs) != 2 {
		t.Fatalf("%+v after %d stocks", run, len(host.jobs))
	}
	if worked, _ := w.MailStep(ctx); worked {
		t.Fatal("a cancelled run was mailed")
	}

	// A script that fails the same way on every stock is not tried on them all.
	failing := f.run(rule, "schedule", true, 0)
	broken := &runner{results: map[string]pinescreen.Result{}}
	for _, symbol := range []string{"1101", "1102", "1103", "1104", "1105", "1106", "2317", "2330", "3008"} {
		broken.results[symbol] = pinescreen.Result{Error: "第 3 行：語法錯誤"}
	}
	w = f.worker([]Runner{broken}, &runner{}, box)
	if worked, err := w.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	run := f.load(failing)
	if run.State != "failed" || run.Error != "第 3 行：語法錯誤" || run.Done != 5 || len(broken.jobs) != 5 || run.MailState != "pending" {
		t.Fatalf("%+v after %d stocks", run, len(broken.jobs))
	}
	// The member is told, without a workbook.
	if worked, err := w.MailStep(ctx); !worked || err != nil || len(box.letters) != 1 || box.letters[0].title != "Pine 腳本通知｜墓盤｜2026-12-04：執行失敗" ||
		!strings.Contains(box.letters[0].body, "第 3 行：語法錯誤") || len(box.letters[0].files) != 0 {
		t.Fatal(worked, err, box.letters)
	}

	// Stocks failing each in its own way are the stocks' failures: the run goes on.
	mixed := f.run(rule, "manual", false, 0)
	varied := &runner{results: map[string]pinescreen.Result{}, failures: map[string]error{"2330": pinescreen.ErrStopped}}
	for i, symbol := range []string{"1101", "1102", "1103", "1104", "1105", "1106"} {
		varied.results[symbol] = pinescreen.Result{Error: fmt.Sprintf("第 %d 檔缺資料", i)}
	}
	w = f.worker([]Runner{varied}, &runner{}, box)
	if worked, err := w.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if run = f.load(mixed); run.State != "completed" || run.Done != 9 || run.Errors != 7 {
		t.Fatalf("%+v", run)
	}
	// The process stopped under 2330 and was started once more for it.
	if got := f.value(`SELECT error FROM pine_notify_results WHERE run_id=$1 AND symbol='2330'`, mixed).(string); !strings.HasPrefix(got, "Pine 執行環境異常") ||
		strings.Count(strings.Join(varied.symbols(), ","), "2330") != 2 {
		t.Fatal(got, varied.symbols())
	}

	// A small scope whose every stock failed is a failed run too.
	small := f.run(f.rule(ruleOptions{universe: Universe{Markets: []string{"tpex"}}}), "manual", false, 0)
	w = f.worker([]Runner{&runner{results: map[string]pinescreen.Result{"6488": {Error: "沒有 K 棒"}}}}, &runner{}, box)
	if worked, err := w.BatchStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if run = f.load(small); run.State != "failed" || run.Error != "沒有 K 棒" || run.MailState != "skipped" {
		t.Fatalf("%+v", run)
	}

	// A scope without stocks, an owner who is no longer a member, a service without Pine.
	empty := f.run(f.rule(ruleOptions{universe: Universe{Markets: []string{"emerging"}}}), "manual", false, 0)
	if worked, err := w.BatchStep(ctx); !worked || err == nil {
		t.Fatal(worked, err)
	}
	if run = f.load(empty); run.State != "failed" || !strings.Contains(run.Error, "沒有任何股票") {
		t.Fatalf("%+v", run)
	}
	orphan := f.run(rule, "manual", false, 0)
	f.sql(`UPDATE users SET status='suspended' WHERE id=$1`, f.owner)
	if worked, err := w.BatchStep(ctx); !worked || err == nil {
		t.Fatal(worked, err)
	}
	if run = f.load(orphan); run.State != "failed" || run.Error != "通知的帳號已停用" {
		t.Fatalf("%+v", run)
	}
	f.sql(`UPDATE users SET status='active' WHERE id=$1`, f.owner)
	bare := f.run(rule, "manual", false, 0)
	w = f.worker(nil, nil, box)
	if worked, err := w.BatchStep(ctx); !worked || err == nil {
		t.Fatal(worked, err)
	}
	if run = f.load(bare); run.State != "failed" || !strings.Contains(run.Error, "沒有安裝 Pine 執行環境") {
		t.Fatalf("%+v", run)
	}
}

func TestMailIsTriedAgainSkippedOrGivenUp(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	finished := func(rule int64, mail bool) int64 {
		id := f.run(rule, "schedule", mail, 0)
		host := &runner{results: map[string]pinescreen.Result{"2330": {Time: dayBar, Labels: label("帶量主攻")}}}
		if worked, err := f.worker([]Runner{host}, nil, &postbox{}).BatchStep(ctx); !worked || err != nil {
			t.Fatal(worked, err)
		}
		f.sql(`UPDATE pine_notify_runs SET origin='manual' WHERE id=$1`, id)
		return id
	}
	rule := f.rule(ruleOptions{})
	box := &postbox{err: errors.New("451 temporary failure")}
	w := f.worker(nil, nil, box)

	id := finished(rule, true)
	for try := 1; try <= mailTries; try++ {
		if worked, err := w.MailStep(ctx); !worked || err != nil {
			t.Fatal(try, worked, err)
		}
		run := f.load(id)
		want := "pending"
		if try == mailTries {
			want = "failed"
		}
		if run.MailState != want || run.MailAttempts != try {
			t.Fatalf("try %d: %+v", try, run)
		}
		// The next try waits five minutes.
		if worked, _ := w.MailStep(ctx); worked {
			t.Fatalf("try %d was repeated at once", try)
		}
		f.sql(`UPDATE pine_notify_runs SET mail_next=now() WHERE id=$1`, id)
	}
	if f.value(`SELECT mail_error FROM pine_notify_runs WHERE id=$1`, id) != "寄信服務沒有收下這封信" {
		t.Fatal("mail error")
	}

	// No verified address: no later try can mend it.
	id = finished(rule, true)
	box.err = fmt.Errorf("%w：帳號沒有已驗證的 Email", ErrUndeliverable)
	if worked, err := w.MailStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if run := f.load(id); run.MailState != "failed" || run.MailAttempts != 1 ||
		f.value(`SELECT mail_error FROM pine_notify_runs WHERE id=$1`, id) != "無法寄送：帳號沒有已驗證的 Email" {
		t.Fatalf("%+v", run)
	}

	// A run asked for without mail is not mailed.
	box.err = nil
	if id = finished(rule, false); f.load(id).MailState != "skipped" {
		t.Fatal("mailed a run made without mail")
	}
	// A day without listed stocks is mailed, unless the member asked for quiet.
	loud := finished(f.rule(ruleOptions{markers: []string{"不會出現"}}), true)
	quiet := finished(f.rule(ruleOptions{markers: []string{"不會出現"}, quiet: true}), true)
	for range 2 {
		if worked, err := w.MailStep(ctx); !worked || err != nil {
			t.Fatal(worked, err)
		}
	}
	if f.load(loud).MailState != "sent" || f.load(quiet).MailState != "skipped" || len(box.letters) != 1 || !strings.Contains(box.letters[0].title, "0 檔符合") {
		t.Fatal(f.load(loud).MailState, f.load(quiet).MailState, len(box.letters))
	}
	// A service set up without mail says so once.
	id = finished(rule, true)
	w.Mail = nil
	if worked, err := w.MailStep(ctx); !worked || err != nil || f.load(id).MailState != "failed" {
		t.Fatal(worked, err)
	}
}

func TestAScriptsTextsAreReadWhileItWaits(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	state := func(id int64) (string, pinescreen.Analysis) {
		t.Helper()
		var s string
		var a pinescreen.Analysis
		if err := f.s.DB.QueryRow(ctx, `SELECT analysis_state,coalesce(analysis,'{}') FROM pine_notify_rules WHERE id=$1`, id).Scan(&s, &a); err != nil {
			t.Fatal(err)
		}
		return s, a
	}
	rule := f.rule(ruleOptions{})
	quick := &runner{analysis: pinescreen.Analysis{MS: 40, Title: "通知", Sinks: 1, Candidates: []pinescreen.Candidate{{Text: "帶量主攻", Kinds: []string{"label"}, Lines: []int{4}}}}}
	w := f.worker(nil, quick, &postbox{})
	// Nothing waits: the fixture's rules are read already.
	if worked, err := w.QuickStep(ctx); worked || err != nil {
		t.Fatal(worked, err)
	}
	f.sql(`UPDATE pine_notify_rules SET analysis_state='pending',analysis=NULL WHERE id=$1`, rule)
	if worked, err := w.QuickStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if s, a := state(rule); s != "done" || a.Title != "通知" || len(a.Candidates) != 1 || a.Candidates[0].Text != "帶量主攻" || !slices.Equal(quick.sources, []string{script}) {
		t.Fatal(s, a, quick.sources)
	}
	// A script that does not compile keeps its diagnostic.
	quick.analysis = pinescreen.Analysis{Error: "第 3 行：語法錯誤"}
	f.sql(`UPDATE pine_notify_rules SET analysis_state='pending' WHERE id=$1`, rule)
	w.QuickStep(ctx)
	if s, a := state(rule); s != "failed" || a.Error != "第 3 行：語法錯誤" || a.Candidates == nil {
		t.Fatal(s, a)
	}
	// Edited while it was read: the new text still waits.
	quick.onRun = func(string) { f.sql(`UPDATE pine_notify_rules SET source=source||E'\n// edited' WHERE id=$1`, rule) }
	f.sql(`UPDATE pine_notify_rules SET analysis_state='pending' WHERE id=$1`, rule)
	w.QuickStep(ctx)
	if s, _ := state(rule); s != "pending" {
		t.Fatal(s)
	}
	quick.onRun, quick.analysis = nil, pinescreen.Analysis{Sinks: 0}
	w.QuickStep(ctx)
	if s, a := state(rule); s != "done" || a.Candidates == nil || len(quick.sources) != 4 || !strings.HasSuffix(quick.sources[3], "// edited") {
		t.Fatal(s, a, len(quick.sources))
	}
	// The process failing is not the script's fault, and is not left to spin.
	quick.broken = pinescreen.ErrStopped
	f.sql(`UPDATE pine_notify_rules SET analysis_state='pending' WHERE id=$1`, rule)
	if worked, err := w.QuickStep(ctx); !worked || err != nil {
		t.Fatal(worked, err)
	}
	if s, a := state(rule); s != "failed" || a.Error != "剖析環境異常，請稍後再試" {
		t.Fatal(s, a)
	}
	// A service without the Pine engine says so.
	f.sql(`UPDATE pine_notify_rules SET analysis_state='pending' WHERE id=$1`, rule)
	f.worker(nil, nil, &postbox{}).QuickStep(ctx)
	if s, a := state(rule); s != "failed" || !strings.Contains(a.Error, "沒有安裝 Pine 執行環境") {
		t.Fatal(s, a)
	}
}

func TestOldRunsArePrunedWithTheirStocks(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	rule := f.rule(ruleOptions{})
	old, recent, waiting := f.run(rule, "manual", false, 0), f.run(rule, "manual", false, 0), f.run(rule, "manual", false, 0)
	f.sql(`UPDATE pine_notify_runs SET state='completed' WHERE id IN ($1,$2)`, old, recent)
	f.sql(`UPDATE pine_notify_runs SET created_at=now()-interval '61 days' WHERE id IN ($1,$2)`, old, waiting)
	f.sql(`INSERT INTO pine_notify_results(run_id,symbol,status) VALUES($1,'2330','ok'),($2,'2330','ok')`, old, recent)
	if err := Prune(ctx, f.s); err != nil {
		t.Fatal(err)
	}
	if f.value(`SELECT count(*) FROM pine_notify_runs`) != int64(2) || f.value(`SELECT count(*) FROM pine_notify_results`) != int64(1) ||
		f.value(`SELECT count(*) FROM pine_notify_runs WHERE id=$1`, old) != int64(0) {
		t.Fatal("pruning")
	}
}
