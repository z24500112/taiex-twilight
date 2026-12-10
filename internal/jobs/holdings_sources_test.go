package jobs

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

type fakeSITCA struct {
	quarters, companies []string
	holdings            map[string][]provider.SITCAHolding
	errs                map[string]error
	calls               []string
}

func (f *fakeSITCA) Offered() ([]string, []string) { return f.quarters, f.companies }
func (f *fakeSITCA) CompanyName(company string) string {
	return map[string]string{"A0001": "兆豐投信", "A0005": "元大投信"}[company]
}
func (f *fakeSITCA) Holdings(_ context.Context, quarter, company string) ([]provider.SITCAHolding, error) {
	f.calls = append(f.calls, quarter+" "+company)
	if err := f.errs[quarter+" "+company]; err != nil {
		return nil, err
	}
	return f.holdings[quarter+" "+company], nil
}

// The report's import is a job of a quarter, queued by the schedule for the
// newest quarter with companies due, one job at a time.
func TestSITCAHoldingsJobs(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	fake := &fakeSITCA{quarters: []string{"202106", "202606", "202609"}, companies: []string{"A0001", "A0005"},
		holdings: map[string][]provider.SITCAHolding{"202609 A0005": {
			{Fund: "元大富櫃50基金", Kind: "國內上櫃", Symbol: "6182", Amount: 13699000},
			{Fund: "元大卓越基金", Kind: "國內上櫃", Symbol: "6182", Amount: 172900000},
			{Fund: "元大卓越基金", Kind: "國內上櫃", Symbol: "6182", Amount: 1},
		}},
		errs: map[string]error{"202606 A0005": errors.New("投信投顧公會 HTTP 500"), "202606 A0001": &store.SourceCooldownError{RetryAfter: 2 * time.Hour}}}
	opened := 0
	previous, pause := openSITCA, sitcaPause
	openSITCA = func(context.Context, *provider.Official) (sitcaReport, error) { opened++; return fake, nil }
	sitcaPause = 0
	t.Cleanup(func() { openSITCA, sitcaPause = previous, pause })
	count := func(query string, args ...any) (n int) {
		t.Helper()
		if err := s.DB.QueryRow(ctx, query, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	scheduler := &Worker{S: s}
	lane := &Worker{S: s, Lane: "mops"}
	// run steps the newest import job until it settles or waits.
	run := func() (id int64, state string) {
		t.Helper()
		if err := scheduler.scheduleSITCAHoldings(ctx); err != nil {
			t.Fatal(err)
		}
		if err := s.DB.QueryRow(ctx, `SELECT max(id) FROM jobs WHERE kind='sitca-holdings'`).Scan(&id); err != nil {
			t.Fatal(err)
		}
		// The database's clock may run ahead of the test's.
		s.DB.Exec(ctx, `UPDATE jobs SET next_run=now()-interval '1 minute' WHERE id=$1 AND state IN ('queued','waiting')`, id)
		for range 6 {
			j, err := lane.claim(ctx)
			if err != nil {
				break
			}
			if err = lane.step(ctx, j); err != nil {
				lane.fail(ctx, j, err)
				s.DB.Exec(ctx, `UPDATE jobs SET next_run=now()-interval '1 minute' WHERE id=$1 AND state='waiting' AND next_run<now()+interval '5 minutes'`, id)
			}
		}
		s.DB.QueryRow(ctx, `SELECT state FROM jobs WHERE id=$1`, id).Scan(&state)
		return
	}
	// The first schedule lists the quarters (not the one before the report's
	// first) and queues the newest quarter: the job imports its companies.
	id, state := run()
	if count(`SELECT count(*) FROM sitca_imports`) != 4 || state != "completed" || fake.calls[0] != "202609 A0001" || fake.calls[1] != "202609 A0005" || opened != 2 {
		t.Fatal("newest quarter", state, fake.calls, opened)
	}
	var total, done int
	var params, message string
	s.DB.QueryRow(ctx, `SELECT total,done,params->>'end',message FROM jobs WHERE id=$1`, id).Scan(&total, &done, &params, &message)
	if total != 2 || done != 2 || params != "2026-09-30" || message != "投信基金季持股匯入完成" {
		t.Fatal("job", total, done, params, message)
	}
	if count(`SELECT count(*) FROM job_items WHERE job_id=$1 AND symbol='A0005' AND row_count=2 AND message LIKE '%元大投信%'`, id) != 1 {
		t.Fatal("item")
	}
	var amount float64
	if err := s.DB.QueryRow(ctx, `SELECT sum(amount) FROM sitca_fund_holdings WHERE quarter_end='2026-09-30' AND symbol='6182'`).Scan(&amount); err != nil || amount != 13699000+172900001 {
		t.Fatal("holdings", amount, err)
	}
	if count(`SELECT count(*) FROM sitca_fund_holdings`) != 2 || count(`SELECT row_count FROM sitca_imports WHERE quarter_end='2026-09-30' AND company='A0005'`) != 2 {
		t.Fatal("a fund's repeated stock is one row")
	}
	// The report's page is kept between the steps and quarters; a cooldown
	// leaves the company untried and the job waits as long as asked.
	id, state = run()
	var wait bool
	var attempts int
	s.DB.QueryRow(ctx, `SELECT j.next_run>now()+interval '90 minutes',i.attempts FROM jobs j JOIN job_items i ON i.job_id=j.id WHERE j.id=$1 AND i.symbol='A0001'`, id).Scan(&wait, &attempts)
	if state != "waiting" || !wait || attempts != 0 || count(`SELECT count(*) FROM jobs WHERE kind='sitca-holdings'`) != 2 {
		t.Fatal("cooldown", state, wait, attempts)
	}
	if err := scheduler.scheduleSITCAHoldings(ctx); err != nil || count(`SELECT count(*) FROM jobs WHERE kind='sitca-holdings'`) != 2 {
		t.Fatal("queued beside an active job", err)
	}
	// A company that keeps failing is settled as failed and waits half an
	// hour for the next job.
	delete(fake.errs, "202606 A0001")
	fake.holdings["202606 A0001"] = []provider.SITCAHolding{{Fund: "兆豐台灣基金", Kind: "國內上市", Symbol: "2330", Amount: 5}}
	s.DB.Exec(ctx, `UPDATE jobs SET next_run=now()-interval '1 minute' WHERE id=$1`, id)
	_, state = run()
	if state != "completed_with_errors" || count(`SELECT failed FROM jobs WHERE id=$1`, id) != 1 ||
		count(`SELECT count(*) FROM sitca_imports WHERE quarter_end='2026-06-30' AND company='A0005' AND error IS NOT NULL AND imported_at IS NULL AND next_attempt BETWEEN now()+interval '25 minutes' AND now()+interval '35 minutes'`) != 1 ||
		count(`SELECT count(*) FROM sitca_imports WHERE quarter_end='2026-06-30' AND company='A0001' AND imported_at IS NOT NULL`) != 1 {
		t.Fatal("failure", state)
	}
	// Nothing due: no job, and the page is listed once a day.
	before := opened
	if err := scheduler.scheduleSITCAHoldings(ctx); err != nil || count(`SELECT count(*) FROM jobs WHERE kind='sitca-holdings'`) != 2 || opened != before {
		t.Fatal("nothing due", err, opened)
	}
	// The post-close window holds the job back.
	s.DB.Exec(ctx, `UPDATE sitca_imports SET next_attempt=now()-interval '1 minute' WHERE error IS NOT NULL`)
	s.DB.Exec(ctx, `INSERT INTO postclose_days(day,starts_at) VALUES(CURRENT_DATE,now()-interval '1 minute')`)
	calls := len(fake.calls)
	id, state = run()
	if state != "waiting" || len(fake.calls) != calls {
		t.Fatal("ran in the post-close window", state, fake.calls)
	}
	if msg := ""; s.DB.QueryRow(ctx, `SELECT message FROM jobs WHERE id=$1`, id).Scan(&msg) != nil || msg != "盤後收檔期間暫停，稍後續抓投信基金季持股" {
		t.Fatal("post-close message", msg)
	}
}

func TestMopsInsiderBackfill(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	page, err := os.ReadFile("../provider/testdata/mops-stapap1-6182-11509.html")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('6182','合晶','tpex','stock'),('2330','台積電','twse','stock'),('0050','元大台灣50','twse','etf'),('7777','興櫃','emerging','stock');
 INSERT INTO prices(symbol,date,market,source,revision) SELECT s,d::date,'twse','test',1 FROM unnest(ARRAY['6182','2330','0050','7777']) s CROSS JOIN unnest(ARRAY['2026-08-03','2026-09-01']) d;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('MOPSInsiderHoldings','2330','2026-09-30','holdings','{"published_on":"2026-10-16"}',1);
 INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message) VALUES('2330','MOPSInsiderHoldings','2026-08-31','2026-08-31','mops','no_data',0,'x')`); err != nil {
		t.Fatal(err)
	}
	pages := map[string][]byte{"6182 2026-09": page, "6182 2026-08": []byte("<html><body>查無資料</body></html>")}
	var asked []string
	previous := insiderHistoryPage
	insiderHistoryPage = func(_ context.Context, _ *provider.Official, symbol string, year int, month time.Month) ([]byte, error) {
		key := symbol + " " + time.Date(year, month, 1, 0, 0, 0, 0, time.UTC).Format("2006-01")
		asked = append(asked, key)
		if p, ok := pages[key]; ok {
			return p, nil
		}
		return []byte("<html><body>Too many requests</body></html>"), nil
	}
	t.Cleanup(func() { insiderHistoryPage = previous })
	id, err := QueueInsiderHistory(ctx, s, nil, "2026-08", "2026-09")
	if err != nil {
		t.Fatal(err)
	}
	// The database's clock may run ahead of the test's.
	s.DB.Exec(ctx, `UPDATE jobs SET next_run=now()-interval '1 minute'`)
	w := &Worker{S: s, Lane: "mops"}
	for range 4 {
		j, err := w.claim(ctx)
		if err != nil {
			t.Log("claim:", err)
			break
		}
		if err = w.step(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	var state string
	var total, done int
	s.DB.QueryRow(ctx, `SELECT state,total,done FROM jobs WHERE id=$1`, id).Scan(&state, &total, &done)
	if state != "completed" || total != 2 || done != 2 || len(asked) != 2 || asked[0] != "6182 2026-09" {
		t.Fatal("job", state, total, done, asked)
	}
	var published string
	var estimated bool
	var held int64
	if err := s.DB.QueryRow(ctx, `SELECT payload->>'published_on',(payload->>'published_estimated')::boolean,(payload->>'held')::bigint FROM dataset_records
 WHERE dataset='MOPSInsiderHoldings' AND symbol='6182' AND date='2026-09-30'`).Scan(&published, &estimated, &held); err != nil {
		t.Fatal(err)
	}
	if published != "2026-10-20" || !estimated || held <= 0 {
		t.Fatal("record", published, estimated, held)
	}
	var status string
	s.DB.QueryRow(ctx, `SELECT status FROM coverage WHERE symbol='6182' AND dataset='MOPSInsiderHoldings' AND start_date='2026-08-31'`).Scan(&status)
	if status != "no_data" {
		t.Fatal("no report", status)
	}
	// A page of neither kind is MOPS asking to wait: the job waits, and the
	// company-month fails on its fifth such page.
	s.DB.Exec(ctx, `UPDATE instruments SET market='twse' WHERE symbol='7777'`)
	id, _ = QueueInsiderHistory(ctx, s, []string{"7777"}, "2026-09", "2026-09")
	s.DB.Exec(ctx, `UPDATE jobs SET next_run=now()-interval '1 minute' WHERE id=$1`, id)
	for range 2 {
		j, err := w.claim(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err = w.step(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	var attempts int
	var wait bool
	s.DB.QueryRow(ctx, `SELECT j.state,j.next_run>now()+interval '5 minutes',i.attempts FROM jobs j JOIN job_items i ON i.job_id=j.id WHERE j.id=$1`, id).Scan(&state, &wait, &attempts)
	if state != "waiting" || !wait || attempts != 1 {
		t.Fatal("throttled", state, wait, attempts)
	}
	tries := len(asked)
	for range 8 {
		s.DB.Exec(ctx, `UPDATE jobs SET next_run=now()-interval '1 minute' WHERE id=$1 AND state='waiting'`, id)
		j, err := w.claim(ctx)
		if err != nil {
			break
		}
		if err = w.step(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	var item string
	s.DB.QueryRow(ctx, `SELECT j.state,i.state FROM jobs j JOIN job_items i ON i.job_id=j.id WHERE j.id=$1`, id).Scan(&state, &item)
	if item != "failed" || state != "completed_with_errors" || len(asked)-tries != insiderPageTries-1 {
		t.Fatal("unreadable page", state, item, len(asked)-tries)
	}
}

func TestScheduleInsiderHistory(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := store.TaipeiNow()
	open := time.Date(now.Year(), now.Month()-2, 3, 0, 0, 0, 0, time.UTC)
	recent := time.Date(now.Year(), now.Month()-1, 3, 0, 0, 0, 0, time.UTC)
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('6182','合晶','tpex','stock')`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,market,source,revision) VALUES('6182',$1,'tpex','test',1),('6182',$2,'tpex','test',1)`, open, recent); err != nil {
		t.Fatal(err)
	}
	w := &Worker{S: s}
	jobs := func() (n int) {
		s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE kind='mops-insiders'`).Scan(&n)
		return
	}
	if err := w.scheduleInsiderHistory(ctx); err != nil || jobs() != 0 {
		t.Fatal("queued while off", err)
	}
	s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('insider-history-enabled','true')`)
	if err := w.scheduleInsiderHistory(ctx); err != nil || jobs() != 1 {
		t.Fatal("not queued", err)
	}
	// The newest month comes first: last month, which MOPS serves before the open data.
	month := func(at time.Time) (string, string) {
		return at.Format("2006-01-02")[:8] + "01", at.AddDate(0, 1, -at.Day()).Format(time.DateOnly)
	}
	queued := func() (start, end string) {
		s.DB.QueryRow(ctx, `SELECT params->>'start',params->>'end' FROM jobs WHERE kind='mops-insiders' ORDER BY id DESC LIMIT 1`).Scan(&start, &end)
		return
	}
	lastStart, lastEnd := month(recent)
	if start, end := queued(); start != lastStart || end != lastEnd {
		t.Fatal("month", start, end)
	}
	if err := w.scheduleInsiderHistory(ctx); err != nil || jobs() != 1 {
		t.Fatal("queued beside an active job", err)
	}
	noData := func(end string, checked time.Duration) {
		s.DB.Exec(ctx, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows,message,checked_at) VALUES('6182','MOPSInsiderHoldings',$1,$1,'mops','no_data',0,'x',now()-$2*interval '1 second')
 ON CONFLICT DO NOTHING`, end, checked.Seconds())
		s.DB.Exec(ctx, `UPDATE coverage SET checked_at=now()-$2*interval '1 second' WHERE symbol='6182' AND start_date=$1`, end, checked.Seconds())
	}
	// Not filed yet: the month before is next, and last month waits a day.
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE kind='mops-insiders'`)
	noData(lastEnd, 0)
	if err := w.scheduleInsiderHistory(ctx); err != nil || jobs() != 2 {
		t.Fatal("the month before", err)
	}
	olderStart, olderEnd := month(open)
	if start, end := queued(); start != olderStart || end != olderEnd {
		t.Fatal("older month", start, end)
	}
	s.DB.Exec(ctx, `UPDATE jobs SET state='completed' WHERE kind='mops-insiders'`)
	noData(olderEnd, 0)
	if err := w.scheduleInsiderHistory(ctx); err != nil || jobs() != 2 || w.insiderHistoryIdle.IsZero() {
		t.Fatal("nothing left today", err)
	}
	// A day later last month is asked again; an older month MOPS had nothing for is not.
	noData(lastEnd, 25*time.Hour)
	noData(olderEnd, 25*time.Hour)
	w.insiderHistoryIdle = time.Time{}
	if err := w.scheduleInsiderHistory(ctx); err != nil || jobs() != 3 {
		t.Fatal("last month again", err)
	}
	if start, end := queued(); start != lastStart || end != lastEnd {
		t.Fatal("asked again", start, end)
	}
}
