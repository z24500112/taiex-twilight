package jobs

import (
	"context"
	"testing"
)

func TestMinuteCorrectionsRespectClosuresAndMissingCalendar(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('2330','test','twse'),('6182','test','tpex');
 INSERT INTO calendar(market,date,is_open,source) VALUES
 ('all','2026-11-04',false,'test'),('all','2026-11-05',true,'stale-test'),
 ('all','2026-11-06',true,'test'),('all','2026-11-08',true,'exceptional-session-test');
 INSERT INTO market_holidays(date,description) VALUES('2026-11-05','test closure');
 INSERT INTO intraday_interest(symbol,date) VALUES
 ('2330','2026-11-04'),('2330','2026-11-05'),('2330','2026-11-06'),('6182','2026-11-06'),
 ('2330','2026-11-07'),('2330','2026-11-08'),('2330','2026-11-09'),('2330','2026-11-10');
 INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES('2330','2026-11-06',270,1);`)
	if err != nil {
		t.Fatal(err)
	}
	for date, want := range map[string]bool{
		"2026-11-04": true,  // Explicit closure.
		"2026-11-05": true,  // Official holiday overrides stale open data.
		"2026-11-06": false, // Ordinary trading day.
		"2026-11-07": true,  // Saturday without an exceptional open session.
		"2026-11-08": false, // Confirmed historical weekend trading stays eligible.
		"2026-11-09": false, // Missing weekday calendar is not proof of closure.
	} {
		got, err := w.minuteSessionClosed(ctx, date)
		if err != nil || got != want {
			t.Fatalf("%s closed=%v want=%v: %v", date, got, want, err)
		}
	}
	for i := 0; i < 2; i++ {
		if err = w.scheduleMinuteCorrections(ctx, "2026-11-09"); err != nil {
			t.Fatal(err)
		}
	}
	var total, valid, closedKeys int
	err = s.DB.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE
 (params->>'end'='2026-11-06' AND params->'symbols'='["6182"]'::jsonb)
 OR params->>'end' IN ('2026-11-08','2026-11-09')) FROM jobs WHERE kind='datasets'`).Scan(&total, &valid)
	if err != nil || total != 3 || valid != 3 {
		t.Fatalf("expected exactly 3 eligible, deduplicated correction jobs; total=%d valid=%d error=%v", total, valid, err)
	}
	err = s.DB.QueryRow(ctx, `SELECT count(*) FROM settings WHERE key IN ('correct:2026-11-04:2330','correct:2026-11-05:2330','correct:2026-11-07:2330')`).Scan(&closedKeys)
	if err != nil || closedKeys != 0 {
		t.Fatal("closed dates must not consume schedule keys", closedKeys, err)
	}
}

func TestPreviouslyQueuedClosedMinuteDayFinishesWithoutProvider(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	// Deliberately no vault or provider client: a closure must be settled before
	// decryption, budget consumption or any request to the upstream service.
	w := &Worker{S: s}
	if _, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market) VALUES('6182','test','tpex')`); err != nil {
		t.Fatal(err)
	}
	id, err := QueueDatasets(ctx, s, Params{Start: "2026-11-07", End: "2026-11-07", Symbols: []string{"6182"}, Datasets: []string{"TaiwanStockKBar"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for step := 0; step < 2; step++ {
		j, err := w.claim(ctx)
		if err != nil || j.ID != id {
			t.Fatal("claim closure job", j.ID, err)
		}
		if err = w.datasetStep(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	var state, message, itemState string
	var done, total, failed, attempts, rows int
	err = s.DB.QueryRow(ctx, `SELECT j.state,j.message,j.done,j.total,j.failed,i.state,i.attempts,i.row_count
 FROM jobs j JOIN job_items i ON i.job_id=j.id WHERE j.id=$1`, id).Scan(&state, &message, &done, &total, &failed, &itemState, &attempts, &rows)
	if err != nil || state != "completed" || message != closedMinuteMessage || done != 1 || total != 1 || failed != 0 || itemState != "no_data" || attempts != 1 || rows != 0 {
		t.Fatalf("closure incorrectly retried or counted as downloaded: state=%s message=%s done=%d total=%d failed=%d item=%s attempts=%d rows=%d error=%v", state, message, done, total, failed, itemState, attempts, rows, err)
	}
	var spent, official int
	if err = s.DB.QueryRow(ctx, `SELECT COALESCE((SELECT sum(used) FROM provider_budget),0),(SELECT count(*) FROM official_minute_days)`).Scan(&spent, &official); err != nil || spent != 0 || official != 0 {
		t.Fatal("closure spent quota or fabricated minute data", spent, official, err)
	}
}
