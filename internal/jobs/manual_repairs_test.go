package jobs

import (
	"context"
	"strings"
	"testing"
)

// A request made by hand for branch reports ends once only those the source
// has none of are left: they go to the shared repair job, and are asked for
// there. One with other work left, or of other datasets, goes on.
func TestManualBranchRequestsHandOver(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s, Lane: "download"}
	exec := func(q string) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO jobs(id,kind,params,checkpoint,state,total,done,next_run) SELECT n,'datasets',jsonb_build_object('start','2022-03-07','end','2022-03-07','datasets',CASE n WHEN 604 THEN '["TaiwanStockKBar"]'::jsonb ELSE '["TaiwanStockBrokerDailyConcentration","TaiwanStockTradingDailyReport"]' END),
  '{"prepared":true}',CASE n WHEN 603 THEN 'paused' ELSE 'waiting' END,2,1,now()+interval '1 day' FROM generate_series(601,605) n;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,retry_kind,attempts,next_run,message)
 SELECT id,'3090',CASE id WHEN 604 THEN 'TaiwanStockKBar' ELSE 'TaiwanStockTradingDailyReport' END,'2022-03-07'::date+(id-601)::int,'2022-03-07'::date+(id-601)::int,'pending','source_missing',3,now()+interval '1 day','來源尚缺券商分價明細' FROM jobs WHERE id>600;
 INSERT INTO job_items(job_id,symbol,dataset,start_date,end_date,state,attempts) SELECT id,'2929','TaiwanStockTradingDailyReport','2022-03-07','2022-03-07',CASE id WHEN 602 THEN 'pending' ELSE 'fetched' END,1 FROM jobs WHERE id>600`)
	for range 2 {
		if err := w.dispatchReleaseRepairs(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var states, repaired, message string
	if err := s.DB.QueryRow(ctx, `SELECT (SELECT string_agg(id||' '||state||' '||done,', ' ORDER BY id) FROM jobs WHERE id BETWEEN 601 AND 605),
 (SELECT string_agg(i.symbol||' '||i.start_date||' '||i.state||' '||i.attempts||' '||(i.next_run>now()),', ' ORDER BY i.start_date) FROM job_items i JOIN jobs j ON j.id=i.job_id WHERE j.params->>'purpose'='chip-repair'),
 (SELECT message FROM jobs WHERE id=601)`).Scan(&states, &repaired, &message); err != nil {
		t.Fatal(err)
	}
	if states != "601 completed 2, 602 waiting 1, 603 paused 1, 604 waiting 1, 605 completed 2" || repaired != "3090 2022-03-07 pending 3 true, 3090 2022-03-11 pending 3 true" || !strings.Contains(message, "接續回補") {
		t.Fatal(states, repaired, message)
	}
}

// The minute K schedule of a day older than the ten kept up to date ends with
// its job.
func TestOldMinuteScheduleSettles(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO jobs(id,kind,params,state,updated_at) VALUES(701,'datasets','{"purpose":"intraday-recovery","end":"2026-11-11"}','completed_with_errors','2026-11-17 13:13+08'),(702,'datasets','{"purpose":"intraday-recovery","end":"2026-11-12"}','waiting',now()),(703,'datasets','{"purpose":"intraday-recovery","end":"2026-12-28"}','completed',now());
 INSERT INTO dataset_schedule_runs(dataset,target_date,due_at,job_id,state,next_retry) VALUES('TaiwanStockKBar','2026-11-11',now(),701,'queued',now()),('TaiwanStockKBar','2026-11-12',now(),702,'queued',now()),('TaiwanStockKBar','2026-12-28',now(),703,'queued',now())`); err != nil {
		t.Fatal(err)
	}
	if err := w.scheduleMinuteCorrections(ctx, "2026-12-29"); err != nil {
		t.Fatal(err)
	}
	var got string
	if err := s.DB.QueryRow(ctx, `SELECT string_agg(target_date||' '||state||' '||(finished_at IS NOT NULL)||' '||(next_retry IS NULL),', ' ORDER BY target_date) FROM dataset_schedule_runs WHERE dataset='TaiwanStockKBar'`).Scan(&got); err != nil || got != "2026-11-11 completed_with_errors true true, 2026-11-12 queued false false, 2026-12-28 queued false false" {
		t.Fatal(got, err)
	}
}
