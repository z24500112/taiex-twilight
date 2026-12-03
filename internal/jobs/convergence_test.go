package jobs

import (
	"context"
	"testing"
	"time"
)

func TestAutomaticJobsConvergeAcrossBurstsAndRestart(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	seedRefresh(t, s)
	run := func(q string) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	var initial int64
	for wave := 0; wave < 4; wave++ {
		w := Worker{S: s, Lane: "calculation"}
		run(`UPDATE broker_daily SET top_buy=top_buy+1,revision=nextval('data_revision_seq') WHERE symbol='2330' AND date='2026-10-18'`)
		if err := w.dispatchAnalysisRefresh(ctx); err != nil {
			t.Fatal(err)
		}
		for step := 0; step < 12; step++ {
			var n int
			if e := s.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE checkpoint @> '{"grouped":true}' AND params->>'purpose' IN ('current-analysis','auto-analysis','auto-quality') AND state='queued'`).Scan(&n); e != nil {
				t.Fatal(e)
			}
			if n == 0 {
				break
			}
			j, e := w.claim(ctx)
			if e != nil {
				t.Fatal(e)
			}
			if e = w.step(ctx, j); e != nil {
				t.Fatal(j, e)
			}
		}
		var parents, items, open int
		var maxID int64
		e := s.DB.QueryRow(ctx, `SELECT count(*),sum(total),count(*) FILTER(WHERE state<>'completed'),max(id) FROM jobs WHERE params->>'purpose' IN ('current-analysis','auto-analysis','auto-quality')`).Scan(&parents, &items, &open, &maxID)
		if e != nil || parents != 3 || items != 3 || open != 0 {
			t.Fatal(wave, parents, items, open, e)
		}
		if wave > 0 && maxID != initial {
			t.Fatal("created new group after completion", initial, maxID)
		}
		initial = maxID
	}
	// Only the affected 20 sessions are invalidated by an older branch correction.
	w := Worker{S: s, Lane: "calculation"}
	run(`INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('2330','2026-10-01',1,1)`)
	if err := w.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	var cur, hi string
	e := s.DB.QueryRow(ctx, `SELECT (SELECT state FROM jobs WHERE params->>'purpose'='current-analysis'),i.end_date::text FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE j.params->>'purpose'='auto-analysis' AND i.state='pending'`).Scan(&cur, &hi)
	if e != nil || cur != "completed" || hi != "2026-10-20" {
		t.Fatal(cur, hi, e)
	}
	// Adjacent dirty trading days feed a single overlapping history interval.
	run(`INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('2330','2026-10-02',1,2)`)
	if err := w.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	var ranges int
	if err := s.DB.QueryRow(ctx, `SELECT count(*),max(end_date)::text FROM job_items i JOIN jobs j ON j.id=i.job_id
 WHERE j.params->>'purpose'='auto-analysis' AND i.state='pending'`).Scan(&ranges, &hi); err != nil || ranges != 1 || hi != "2026-10-21" {
		t.Fatal(ranges, hi, err)
	}
	run(`UPDATE broker_branch_days SET revision=2 WHERE symbol='2330';UPDATE prices SET volume=volume+1 WHERE symbol='2330' AND date='2026-10-07'`)
	var full bool
	if e = s.DB.QueryRow(ctx, "SELECT through_date IS NULL FROM analysis_refresh WHERE symbol='2330'").Scan(&full); e != nil || !full {
		t.Fatal("mixed revisions must reach latest day", e)
	}
}

func TestDailyGapsUseOneRetryQueue(t *testing.T) {
	ctx := context.Background()
	s := testStore(t)
	w := Worker{S: s, Lane: "download"}
	exec := func(q string) {
		t.Helper()
		if _, e := s.DB.Exec(ctx, q); e != nil {
			t.Fatal(e)
		}
	}
	exec(`INSERT INTO jobs(id,kind,params,checkpoint,state,total,next_run)
 SELECT n,'datasets','{"purpose":"release-dataset"}','{"prepared":true}','waiting',1,now()+interval '7 days' FROM generate_series(501,503)n;
 UPDATE jobs SET state='paused' WHERE id=503;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind,attempts,next_run)
 SELECT id,'4738','TaiwanStockBrokerDailyConcentration','2026-11-20','2026-11-26'::date+(id-501)::int,'pending','publication',6,now()+interval '7 days' FROM jobs WHERE id BETWEEN 501 AND 503;
 INSERT INTO postclose_gap_owners SELECT dataset,symbol,end_date,end_date,id FROM job_items;`)
	if e := w.dispatchReleaseRepairs(ctx); e != nil {
		t.Fatal(e)
	}
	restarted := Worker{S: s, Lane: "download"}
	if e := restarted.dispatchReleaseRepairs(ctx); e != nil {
		t.Fatal(e)
	}
	var count, items, linked, closed, owner int
	var pool int64
	e := s.DB.QueryRow(ctx, `SELECT count(*),max(id),sum(total),(SELECT count(*) FROM release_repair_links),
 (SELECT count(*) FROM jobs WHERE id IN(501,502) AND state='completed'),(SELECT count(*) FROM release_repair_links l JOIN postclose_gap_owners o ON o.item_id=l.repair_item_id)
 FROM jobs WHERE params->>'purpose'='release-repair'`).Scan(&count, &pool, &items, &linked, &closed, &owner)
	if e != nil || count != 1 || items != 2 || linked != 2 || closed != 2 || owner != 2 {
		t.Fatal(count, items, linked, closed, owner, e)
	}
	var preserved bool
	if e = s.DB.QueryRow(ctx, `SELECT bool_and(i.next_run=orig.next_run AND i.attempts=orig.attempts) FROM release_repair_links l JOIN job_items i ON i.id=l.repair_item_id JOIN job_items orig ON orig.id=l.source_item_id`).Scan(&preserved); e != nil || !preserved {
		t.Fatal(preserved, e)
	}
	if _, e = s.DB.Exec(ctx, `UPDATE job_items SET next_run=now() WHERE job_id=$1 AND end_date='2026-11-26'`, pool); e != nil {
		t.Fatal(e)
	}
	if _, e = s.DB.Exec(ctx, "UPDATE jobs SET next_run=now() WHERE id=$1", pool); e != nil {
		t.Fatal(e)
	}
	j, e := restarted.claim(ctx)
	if e != nil || j.ID != pool {
		t.Fatal(j, e)
	}
	it, e := restarted.claimItem(ctx, j)
	if e != nil || it.End != "2026-11-26" || it.Attempts != 7 {
		t.Fatal(it, e)
	}
	if e = restarted.completeDownload(ctx, j, it, "pending", nil, "仍待發布", 0, nil); e != nil {
		t.Fatal(e)
	}
	if e = restarted.settleItems(ctx, j); e != nil {
		t.Fatal(e)
	}
	var state, kind string
	var wake time.Time
	if e = s.DB.QueryRow(ctx, "SELECT state,retry_kind,next_run FROM job_items WHERE id=$1", it.ID).Scan(&state, &kind, &wake); e != nil || state != "pending" || kind != "publication" || !wake.After(time.Now()) {
		t.Fatal(state, kind, wake, e)
	}
}

func TestAdoptBacklogAndResumeCalculationRepair(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	seedRefresh(t, s)
	w := Worker{S: s, Lane: "calculation"}
	run := func(q string) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	run(`INSERT INTO jobs(id,kind,params,checkpoint,total)
 SELECT n,'recalculate',jsonb_build_object('end','2026-10-25','profile','finmind','purpose','auto-analysis','rule_id',(SELECT max(id) FROM rules)),'{"prepared":true}',1
 FROM generate_series(600,624) n;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date) SELECT id,'2330','analysis','2026-10-01'::date+(id-600)::int,'2026-10-25' FROM jobs WHERE id BETWEEN 600 AND 624;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,attempts) VALUES(600,'0050','analysis','2026-10-01','2026-10-25','fetched',1);
 UPDATE jobs SET total=2,done=1 WHERE id=600;
 UPDATE jobs SET state='paused' WHERE id=624`)
	for turn := 0; turn < 3; turn++ {
		if err := w.adoptAutomaticBacklog(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var target int64
	var parents, items, merged int
	if err := s.DB.QueryRow(ctx, `SELECT max(id),count(*),sum(total),(SELECT count(*) FROM jobs WHERE checkpoint ? 'merged_into')
 FROM jobs WHERE checkpoint @> '{"grouped":true}' AND params->>'purpose'='auto-analysis'`).Scan(&target, &parents, &items, &merged); err != nil || parents != 1 || items != 1 || merged != 24 {
		t.Fatal(target, parents, items, merged, err)
	}
	var preserved bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM job_items WHERE job_id=600 AND symbol='0050' AND state='fetched' AND attempts=1)
 AND EXISTS(SELECT 1 FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE i.symbol='0050' AND j.params->>'purpose'='auto-quality' AND i.state='pending')`).Scan(&preserved); err != nil || !preserved {
		t.Fatal(preserved, err)
	}
	run(`UPDATE job_items SET retry_kind='calculation',next_run=now()+interval '1 hour',attempts=3 WHERE job_id=(SELECT id FROM jobs WHERE checkpoint @> '{"grouped":true}' AND params->>'purpose'='auto-analysis');
 UPDATE jobs SET state='waiting' WHERE checkpoint @> '{"grouped":true}' AND params->>'purpose'='auto-analysis'`)
	if err := w.dispatchReleaseRepairs(ctx); err != nil {
		t.Fatal(err)
	}
	run(`UPDATE job_items SET next_run=now() WHERE job_id=(SELECT id FROM jobs WHERE params->>'purpose'='calculation-repair');
 UPDATE jobs SET next_run=now() WHERE params->>'purpose'='calculation-repair'`)
	j, err := w.claim(ctx)
	if err != nil || j.Params.Purpose != "calculation-repair" {
		t.Fatal(j, err)
	}
	if err = w.step(ctx, j); err != nil {
		t.Fatal(err)
	}
	var published, settled, paused bool
	if err = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM signals WHERE symbol='2330' AND date='2026-10-25'),
 (SELECT state='completed' FROM jobs WHERE id=$1),(SELECT state='paused' FROM jobs WHERE id=624)`, j.ID).Scan(&published, &settled, &paused); err != nil || !published || !settled || !paused {
		t.Fatal(published, settled, paused, err)
	}
}
