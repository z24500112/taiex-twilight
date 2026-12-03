package jobs

import (
	"context"
	"testing"
)

func TestBrokerAbsencesReleaseWaitingJobs(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, q, args...); e != nil {
			t.Fatal(e)
		}
	}
	exec(`INSERT INTO instruments(symbol,name,market) SELECT sym,sym,'tpex' FROM unnest(ARRAY['stop','seen','resume','fresh','traded','unknown','fundamentals','range']) sym;
 UPDATE instruments SET listed_on='2026-11-24' WHERE symbol='fresh';
 INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason) VALUES
 ('stop','suspension','2026-11-19','2026-11-30','2026-11-18','tpex-reduction','stop','減資'),
 ('resume','suspension','2026-11-19','2026-11-23','2026-11-18','tpex-reduction','resume','減資'),
 ('traded','suspension','2026-11-19','2026-11-30','2026-11-18','tpex-reduction','traded','減資'),
 ('seen','suspension',null,null,'2026-11-23','tpex-stopped','seen','停止交易');
 INSERT INTO prices(symbol,date,volume,source,revision,market) VALUES('traded','2026-11-23',50,'test',1,'tpex');
 INSERT INTO jobs(id,kind,params,checkpoint,state,total,done,next_run) VALUES
 (11,'datasets','{"purpose":"release-dataset"}','{"prepared":true}','waiting',2,0,now()+interval '7 days'),
 (12,'datasets','{"purpose":"release-dataset"}','{"prepared":true}','waiting',4,0,now()+interval '7 days'),
 (13,'datasets','{"purpose":"release-dataset"}','{"prepared":true}','completed',1,1,now()),
 (14,'datasets','{"purpose":"release-dataset"}','{"prepared":true}','paused',1,0,now()),
 (15,'datasets','{"purpose":"release-dataset"}','{"prepared":true}','waiting',2,0,now()+interval '7 days');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind,attempts,row_count,next_run)
 SELECT j,s,d,'2026-11-18','2026-11-23',st,kind,3,5,now()+interval '7 days' FROM (VALUES
 (11,'stop','pending','publication'),(11,'seen','pending','publication'),(12,'fresh','pending','publication'),
 (12,'resume','pending','publication'),(12,'traded','pending','publication'),(12,'unknown','pending','publication'),
 (13,'stop','no_data',''),(14,'stop','pending','publication'),(15,'stop','pending','source_missing')
 ) v(j,s,st,kind) CROSS JOIN (VALUES('TaiwanStockBrokerDailyConcentration')) n(d);
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind) VALUES(15,'stop','TaiwanStockShareholding','2026-11-23','2026-11-23','pending','publication');
 INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows) VALUES ('stop','TaiwanStockBrokerDailyConcentration','2026-11-18','2026-11-23','finmind','pending',5);
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,job_id,state) VALUES('TaiwanStockBrokerDailyConcentration','2026-11-23',now(),11,'waiting')`)
	for i := 0; i < 2; i++ {
		if err := w.reconcileBrokerAbsences(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var done, partial, history, active, observations, paused, kept int
	var state, schedule, coverage string
	err := s.DB.QueryRow(ctx, `SELECT (SELECT state FROM jobs WHERE id=11),(SELECT done FROM jobs WHERE id=11),
 (SELECT done FROM jobs WHERE id=12),(SELECT count(*) FROM job_attempt_history),(SELECT count(*) FROM job_items WHERE state='pending' AND job_id=12 AND next_run>now()),
 (SELECT count(*) FROM broker_day_absence('seen','2026-11-24')),(SELECT count(*) FROM job_items WHERE job_id=14 AND state='pending'),
 (SELECT state FROM dataset_schedule_runs WHERE job_id=11),(SELECT status FROM coverage),(SELECT count(*) FROM job_items WHERE job_id=15 AND state='pending')`).Scan(&state, &done, &partial, &history, &active, &observations, &paused, &schedule, &coverage, &kept)
	if err != nil || state != "completed" || done != 2 || partial != 1 || history != 4 || active != 3 || observations != 0 || paused != 1 || schedule != "completed" || coverage != "skipped" || kept != 2 {
		t.Fatal(state, done, partial, history, active, observations, paused, schedule, coverage, kept, err)
	}
	// A single-day download can complete even with the provider disabled.
	exec(`UPDATE providers SET enabled=false WHERE id='finmind';INSERT INTO jobs(id,kind,state,params) VALUES(16,'datasets','running','{}');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES(16,'stop','TaiwanStockBrokerDailyConcentration','2026-11-23','2026-11-23')`)
	j := job{ID: 16, Kind: "datasets", Params: Params{Purpose: "release-dataset"}}
	it, err := w.claimItem(ctx, j)
	if err != nil {
		t.Fatal(err)
	}
	if err = w.downloadItem(ctx, j, it); err != nil {
		t.Fatal(err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT state FROM job_items WHERE job_id=16`).Scan(&state); err != nil || state != "skipped" {
		t.Fatal(state, err)
	}
}

func TestBackgroundCalculationTurnAndRangeReuse(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	_, err := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,params,state,checkpoint,total,updated_at) VALUES
 (11,'recalculate','{"purpose":"current-analysis","end":"2026-11-23"}','queued','{"prepared":true}',1,now()),
 (12,'recalculate','{"purpose":"auto-analysis","rule_id":1,"profile":"finmind"}','queued','{"prepared":true}',1,now()-interval '10 minutes');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES(12,'A','analysis','2026-11-19','2026-11-22')`)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if err = queueHistoryRefresh(ctx, tx, []string{"A", "B"}, []string{"2026-11-01", "2026-11-02"}, []string{"2026-11-22", "2026-11-22"}, "2026-11-23", 1); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var start string
	var count int
	if err = s.DB.QueryRow(ctx, `SELECT start_date::text,(SELECT count(*) FROM job_items) FROM job_items WHERE job_id=12`).Scan(&start, &count); err != nil || start != "2026-11-01" || count != 2 {
		t.Fatal(start, count, err)
	}
	w := Worker{S: s, Lane: "calculation"}
	j, err := w.claim(ctx)
	if err != nil || j.ID != 11 {
		t.Fatal(j, err)
	}
	if _, err = s.DB.Exec(ctx, "UPDATE jobs SET state='queued' WHERE id=11"); err != nil {
		t.Fatal(err)
	}
	w.calculationSteps = 16
	j, err = w.claim(ctx)
	if err != nil || j.ID != 12 {
		t.Fatal(j, err)
	}
}
