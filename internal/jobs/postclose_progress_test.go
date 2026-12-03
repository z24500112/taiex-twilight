package jobs

import (
	"context"
	"testing"
	"time"
)

func TestPublishedResultsDuringDeferredDailyRelease(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s, Lane: "download"}
	calc := Worker{S: s, Lane: "calculation"}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	seedRefresh(t, s)
	const day = "2026-10-25"
	exec(`INSERT INTO instruments(symbol,name,market,kind) VALUES('8291','A','tpex','stock'),('8444','B','tpex','stock');
 INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT symbol,'2026-10-25',100,'tpex','test',1 FROM instruments WHERE symbol IN ('8291','8444');
 INSERT INTO jobs(id,kind,state,params,checkpoint,total) VALUES(8509,'daily','queued','{"purpose":"release-daily","start":"2026-10-21","end":"2026-10-25"}','{"prepared":true}',0),
 (8553,'datasets','running','{"purpose":"release-dataset","end":"2026-10-25"}','{"prepared":true}',2731);
 UPDATE jobs SET stage='core',pipeline_id=8509 WHERE id IN (8509,8553);
 INSERT INTO job_dependencies VALUES(8509,8553);
 INSERT INTO postclose_days(day,starts_at) VALUES('2026-10-25',now()-interval '1 hour');
 INSERT INTO postclose_releases(day,source,dataset,name,due_at) VALUES('2026-10-25','stock','TaiwanStockBrokerDailyConcentration','主力',now()-interval '1 hour');
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,job_id,pipeline_id,state) VALUES('TaiwanStockBrokerDailyConcentration','2026-10-25',now(),8553,8509,'waiting');
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state) SELECT 8553,'ok'||n,'TaiwanStockBrokerDailyConcentration','2026-10-25','2026-10-25','fetched' FROM generate_series(1,2729)n;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) SELECT 8553,s,'TaiwanStockBrokerDailyConcentration','2026-10-25','2026-10-25' FROM unnest(ARRAY['8291','8444'])s`)
	parent := job{ID: 8553, Kind: "datasets", Params: Params{Purpose: "release-dataset"}, Prepared: true}
	for n := 0; n < 2; n++ {
		it, err := w.claimItem(ctx, parent)
		if err != nil {
			t.Fatal(err)
		}
		if err = w.completeDownload(ctx, parent, it, "pending", nil, "當日主力待補", 0, nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.settleItems(ctx, parent); err != nil {
		t.Fatal(err)
	}
	if err := calc.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	cj, err := calc.claim(ctx)
	if err != nil || cj.Params.Purpose != "current-analysis" {
		t.Fatal(cj, err)
	}
	if err = calc.step(ctx, cj); err != nil {
		t.Fatal(err)
	}
	var visible int
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM signals WHERE date=$1 AND profile='finmind'`, day).Scan(&visible); err != nil || visible != 1 {
		t.Fatal("first symbol must already be visible", visible, err)
	}
	root, err := w.claim(ctx)
	if err != nil || root.ID != 8509 {
		t.Fatal("root still held by deferred items", root, err)
	}
	var release string
	if err = s.DB.QueryRow(ctx, "SELECT state FROM postclose_release_status WHERE dataset='TaiwanStockBrokerDailyConcentration'").Scan(&release); err != nil || release != "completed_with_errors" {
		t.Fatal(release, err)
	}
	// A restart before the deadline must retain both retries; only one becomes due.
	exec("UPDATE job_items SET next_run=now() WHERE job_id=8553 AND symbol='8291'")
	exec("UPDATE jobs SET next_run=now() WHERE id=8553")
	restarted := Worker{S: s, Lane: "download"}
	next, err := restarted.claim(ctx)
	if err != nil || next.ID != 8553 {
		t.Fatal(next, err)
	}
	retry, err := restarted.claimItem(ctx, next)
	if err != nil || retry.Symbol != "8291" || retry.Attempts != 2 {
		t.Fatal(retry, err)
	}
	if err = restarted.completeDownload(ctx, next, retry, "fetched", nil, "已補回", 0, func() error {
		_, err := s.DB.Exec(ctx, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES('8291',$1,50,0,15,'test',nextval('data_revision_seq'))`, day)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err = restarted.settleItems(ctx, next); err != nil {
		t.Fatal(err)
	}
	var pending int
	var due time.Time
	if err = s.DB.QueryRow(ctx, `SELECT count(*),min(next_run) FROM job_items WHERE job_id=8553 AND state='pending' AND retry_kind='publication'`).Scan(&pending, &due); err != nil || pending != 1 || !due.After(time.Now()) {
		t.Fatal(pending, due, err)
	}
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FROM analysis_refresh WHERE symbol='8291'`).Scan(&pending); err != nil || pending != 1 {
		t.Fatal("correction lost", pending, err)
	}
}

func TestHistoricalDeferredReleaseAdoption(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s}
	_, err := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,state,params,total,done,checkpoint)
 SELECT n,'datasets','completed','{"purpose":"release-dataset"}',1,1,'{"prepared":true}' FROM generate_series(101,103)n;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,message,attempts)
 SELECT n,'8291','TaiwanStockBrokerDailyConcentration','2026-11-20',CASE WHEN n=103 THEN '2026-11-21'::date ELSE '2026-11-20'::date END,'no_data','本輪重試後仍缺少目標日期',3 FROM generate_series(101,103)n;
 INSERT INTO market_holidays VALUES('2026-11-21','休市');
 UPDATE postclose_gap_scan SET through_item=(SELECT max(id) FROM job_items)`)
	if err != nil {
		t.Fatal(err)
	}
	for n := 0; n < 2; n++ {
		if err = w.restorePostcloseGaps(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var active, attempts, history int
	err = s.DB.QueryRow(ctx, `SELECT count(*),max(attempts),(SELECT count(*) FROM job_attempt_history) FROM job_items WHERE state='pending'`).Scan(&active, &attempts, &history)
	if err != nil || active != 1 || attempts != 3 || history != 1 {
		t.Fatal(active, attempts, history, err)
	}
}

func TestCalculationDefersOnlyTheFailedSymbol(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	seedRefresh(t, s)
	const day = "2026-10-25"
	var id int64
	if err := s.DB.QueryRow(ctx, `INSERT INTO jobs(kind,state,params,checkpoint,total) VALUES('recalculate','running','{"purpose":"current-analysis","profile":"finmind","end":"2026-10-25"}','{"prepared":true}',2) RETURNING id`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) VALUES($1,'unknown','analysis',$2,$2),($1,'2330','analysis',$2,$2)`, id, day); err != nil {
		t.Fatal(err)
	}
	w := Worker{S: s, Lane: "calculation"}
	j := job{ID: id, Kind: "recalculate", Prepared: true, Params: Params{Purpose: "current-analysis", Profile: "finmind", End: day}}
	if err := w.step(ctx, j); err != nil {
		t.Fatal(err)
	}
	next, err := w.claim(ctx)
	if err != nil || next.ID != id {
		t.Fatal("ready sibling blocked by failed calculation", next, err)
	}
	if err = w.step(ctx, next); err != nil {
		t.Fatal(err)
	}
	var pending, visible, history int
	err = s.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE state='pending' AND retry_kind='calculation' AND next_run>now()),
 (SELECT count(*) FROM signals WHERE date=$2 AND symbol='2330'),(SELECT count(*) FROM job_attempt_history WHERE job_id=$1)
 FROM job_items WHERE job_id=$1`, id, day).Scan(&pending, &visible, &history)
	if err != nil || pending != 1 || visible != 1 || history != 1 {
		t.Fatal(pending, visible, history, err)
	}
}
