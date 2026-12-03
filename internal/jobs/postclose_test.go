package jobs

import (
	"context"
	"github.com/jackc/pgx/v5"
	"testing"
	"time"
	"twstock/internal/marketdata"
)

func TestPostcloseHandoffRestartAndRelease(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, sql, args...); e != nil {
			t.Fatal(e)
		}
	}
	queue := func(kind string, p Params) int64 {
		t.Helper()
		id, e := s.Queue(ctx, kind, p, nil)
		if e != nil {
			t.Fatal(e)
		}
		return id
	}
	const day = "2090-11-17"
	first := time.Date(2090, 11, 17, 16, 0, 0, 0, marketdata.Taipei)
	later := first.Add(4 * time.Hour)
	overnight := first.Add(9 * time.Hour)
	addItem := func(id int64, sym, dataset string) {
		exec(`INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,$2,$3,$4,$4)`, id, sym, dataset, day)
	}
	dl := Worker{S: s, Lane: "download"}
	calc := Worker{S: s, Lane: "calculation"}
	minute := Worker{S: s, Lane: "minute"}
	history := queue("datasets", Params{})
	addItem(history, "A", "history")
	addItem(history, "B", "history")
	minutes := queue("datasets", Params{Datasets: []string{"TaiwanStockKBar"}})
	addItem(minutes, "C", "TaiwanStockKBar")
	addItem(minutes, "D", "TaiwanStockKBar")
	backgroundCalc := queue("recalculate", Params{})
	exec(`INSERT INTO postclose_days VALUES($1,$2,NULL)`, day, first)
	exec(`INSERT INTO postclose_releases(day,source,dataset,name,due_at,dispatched_at) VALUES($1,'minute','TaiwanStockKBar','分鐘',$2,$2),($1,'pipeline','daily','盤後分析',$3,NULL)`, day, first, later)
	claimed, e := dl.claimAt(ctx, first.Add(-time.Second))
	if e != nil || claimed.ID != history {
		t.Fatal("before first release", claimed, e)
	}
	old, e := dl.claimItemAt(ctx, claimed, first.Add(-time.Second))
	if e != nil {
		t.Fatal(e)
	}
	// Persist the completed first item and leave one for the idle download lane.
	exec(`UPDATE job_items SET state='fetched' WHERE id=$1`, old.ID)
	if e = dl.settleItems(ctx, claimed); e != nil {
		t.Fatal(e)
	}
	exec(`INSERT INTO postclose_shared_items(day,source,dataset,job_id,symbol,item_dataset,item_day) VALUES($1,'minute','TaiwanStockKBar',$2,'D','TaiwanStockKBar',$1)`, day, minutes)
	mj, e := minute.claimAt(ctx, first)
	if e != nil || mj.ID != minutes {
		t.Fatal(mj, e)
	}
	it, e := minute.claimItemAt(ctx, mj, first)
	if e != nil || it.Symbol != "D" {
		t.Fatal(it, e)
	}
	exec(`UPDATE job_items SET state='pending',next_run=$2,execution_id=NULL WHERE id=$1`, it.ID, overnight)
	if e = minute.settleItems(ctx, mj); e != nil {
		t.Fatal(e)
	}
	blocked := func(w *Worker, at time.Time) {
		t.Helper()
		if j, err := w.claimAt(ctx, at); err != pgx.ErrNoRows {
			t.Fatalf("unexpected %s claim %+v: %v", w.Lane, j, err)
		}
	}
	for _, tc := range []struct {
		w    *Worker
		want int64
	}{{&dl, history}, {&minute, minutes}, {&calc, backgroundCalc}} {
		j, err := tc.w.claimAt(ctx, first.Add(time.Minute))
		if err != nil || j.ID != tc.want {
			t.Fatal("idle lane failed to claim", tc.w.Lane, j, err)
		}
		if tc.w == &minute {
			item, err := minute.claimItemAt(ctx, j, first.Add(time.Minute))
			if err != nil || item.Symbol != "C" {
				t.Fatal("retry blocked ready sibling", item, err)
			}
			exec("UPDATE job_items SET state='fetched' WHERE id=$1", item.ID)
		}
		if tc.w == &calc {
			exec("UPDATE jobs SET state='completed' WHERE id=$1", j.ID)
		} else {
			exec("UPDATE jobs SET state='queued' WHERE id=$1", j.ID)
		}
	}
	// A restarted coordinator sees the durable scope, the cooldown and manual pause.
	restarted := Worker{S: s, Lane: "minute"}
	exec(`UPDATE jobs SET state='paused' WHERE id=$1`, minutes)
	blocked(&restarted, overnight)
	if e = dl.closePostclose(ctx, overnight); e != nil {
		t.Fatal(e)
	}
	status, e := s.PostcloseStatus(ctx, overnight)
	if e != nil || status["active"] != true || status["held"].(int) != 0 {
		t.Fatal(status, e)
	}
	exec(`UPDATE jobs SET state='needs_input' WHERE id=$1`, minutes)
	blocked(&restarted, overnight)
	exec(`UPDATE jobs SET state='queued' WHERE id=$1`, minutes)
	mj, e = restarted.claimAt(ctx, overnight)
	if e != nil {
		t.Fatal(e)
	}
	resumed, e := restarted.claimItemAt(ctx, mj, overnight)
	if e != nil || resumed.ID != it.ID || resumed.Attempts != 2 {
		t.Fatal(resumed, e)
	}
	exec(`UPDATE job_items SET state='failed' WHERE id=$1`, it.ID)
	if e = restarted.settleItems(ctx, mj); e != nil {
		t.Fatal(e)
	}
	// The next day's due release is admitted even while yesterday awaits quality.
	nextDay := overnight.Format("2006-01-02")
	exec(`INSERT INTO postclose_days VALUES($1,$2,NULL)`, nextDay, overnight)
	exec(`INSERT INTO postclose_releases(day,source,dataset,name,due_at) VALUES($1,'stock','next','隔日',$2)`, nextDay, overnight)
	other := queue("datasets", Params{})
	exec(`INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,job_id,state) VALUES('next',$1,$2,$3,'queued')`, nextDay, overnight, other)
	j, e := dl.claimAt(ctx, overnight)
	if e != nil || j.ID != other {
		t.Fatal("overlapping days", j, e)
	}
	exec(`UPDATE jobs SET state='completed' WHERE id=$1`, other)
	exec(`UPDATE dataset_schedule_runs SET state='completed' WHERE job_id=$1`, other)
	root := queue("daily", Params{Start: day, End: day})
	exec(`UPDATE jobs SET state='completed',pipeline_id=id,stage='core' WHERE id=$1`, root)
	if e = dl.closePostclose(ctx, overnight); e != nil {
		t.Fatal(e)
	}
	if e = dl.advancePipelines(ctx); e != nil {
		t.Fatal(e)
	}
	for _, kind := range []string{"recalculate", "quality_audit"} {
		j, e := calc.claimAt(ctx, overnight)
		if e != nil || j.Kind != kind {
			t.Fatal(j, e)
		}
		exec(`UPDATE jobs SET state='completed' WHERE id=$1`, j.ID)
	}
	if e = dl.closePostclose(ctx, overnight); e != nil {
		t.Fatal(e)
	}
	status, e = s.PostcloseStatus(ctx, overnight)
	if e != nil || status["active"] != false {
		t.Fatal(status, e)
	}
	j, e = dl.claimAt(ctx, overnight)
	if e != nil || j.ID != history {
		t.Fatal("resume history", j, e)
	}
	remaining, e := dl.claimItemAt(ctx, j, overnight)
	if e != nil || remaining.ID == old.ID || remaining.Attempts != 1 {
		t.Fatal("checkpoint lost", remaining, e)
	}
}

func TestPostcloseCalendarAndIdempotentPlanning(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s}
	at := time.Date(2026, 11, 19, 8, 0, 0, 0, marketdata.Taipei)
	if _, e := s.DB.Exec(ctx, `INSERT INTO market_holidays(date,description) VALUES('2026-11-20','測試休市')`); e != nil {
		t.Fatal(e)
	}
	for n := 0; n < 2; n++ {
		if e := w.PlanPostclose(ctx, at); e != nil {
			t.Fatal(e)
		}
	}
	var start time.Time
	var holidays, duplicates int
	if e := s.DB.QueryRow(ctx, `SELECT starts_at FROM postclose_days WHERE day='2026-11-19'`).Scan(&start); e != nil || !start.After(at) {
		t.Fatal(start, e)
	}
	if e := s.DB.QueryRow(ctx, `SELECT count(*) FROM postclose_releases WHERE day='2026-11-20' AND dataset IN ('TaiwanStockPrice','TaiwanStockKBar','daily')`).Scan(&holidays); e != nil || holidays != 0 {
		t.Fatal(holidays, e)
	}
	if e := s.DB.QueryRow(ctx, `SELECT count(*) FROM postclose_releases WHERE day='2026-11-19' AND dataset='TaiwanStockPrice'`).Scan(&duplicates); e != nil || duplicates != 1 {
		t.Fatal(duplicates, e)
	}
	if e := w.dispatchPostclose(ctx, at); e != nil {
		t.Fatal("dispatch", e)
	}
	status, e := s.PostcloseStatus(ctx, start.Add(-time.Second))
	if e != nil || status["active"] != false {
		t.Fatal(status, e)
	}
}

func TestPostcloseAdoptsOutstandingRunsAndOnlyMatchingItems(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s}
	now := time.Date(2026, 11, 19, 19, 0, 0, 0, marketdata.Taipei)
	jobID, err := s.Queue(ctx, "market_data", map[string]string{"purpose": "future_minute", "end": "2026-11-18"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.DB.Exec(ctx, `INSERT INTO market_schedule_runs(dataset,date,due_at,job_id) VALUES('future_minute','2026-11-18',$1,$2)`, now.AddDate(0, 0, -1), jobID); err != nil {
		t.Fatal(err)
	}
	if err = w.PlanPostclose(ctx, now); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM postclose_work WHERE day='2026-11-18' AND job_id=$1`, jobID).Scan(&n); err != nil || n != 1 {
		t.Fatal("outstanding market job", n, err)
	}
	shared, e := s.Queue(ctx, "datasets", Params{Purpose: "chip-history"}, nil)
	if e != nil {
		t.Fatal(e)
	}
	scheduled, e := s.Queue(ctx, "datasets", Params{Purpose: "tracked-branches"}, nil)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES
 ($1,'2330','TaiwanStockTradingDailyReport','2026-11-17','2026-11-17'),($1,'2222','TaiwanStockTradingDailyReport','2026-11-17','2026-11-17'),
 ($2,'2330','TaiwanStockTradingDailyReport','2026-11-17','2026-11-17')`, shared, scheduled); e != nil {
		t.Fatal(e)
	}
	if e = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		return reusePostcloseItems(ctx, tx, job{ID: scheduled, Params: Params{Purpose: "tracked-branches", End: "2026-11-19"}})
	}); e != nil {
		t.Fatal(e)
	}
	if e = s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, scheduled).Scan(&n); e != nil || n != 0 {
		t.Fatal("duplicated scheduled item", n, e)
	}
	if e = s.DB.QueryRow(ctx, `SELECT count(*) FROM postclose_shared_items WHERE job_id=$1 AND symbol='2330' AND exact_item_id IS NOT NULL`, shared).Scan(&n); e != nil || n != 1 {
		t.Fatal("missing shared item", n, e)
	}
}

func TestResumedHistoryRotatesWithinPriority(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s, Lane: "download"}
	for _, id := range []int64{10, 11, 12} {
		if _, err := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,params,updated_at)
 VALUES($1,'datasets','{"purpose":"chip-history","end":"2020-01-31"}',now()-interval '1 day')`, id); err != nil {
			t.Fatal(err)
		}
	}
	for _, want := range []int64{10, 11, 12, 10} {
		j, err := w.claim(ctx)
		if err != nil || j.ID != want {
			t.Fatal(j.ID, want, err)
		}
		if _, err = s.DB.Exec(ctx, `UPDATE jobs SET state='queued',updated_at=clock_timestamp() WHERE id=$1`, j.ID); err != nil {
			t.Fatal(err)
		}
	}
}
