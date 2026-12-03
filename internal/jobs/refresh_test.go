package jobs

import (
	"context"
	"fmt"
	"math"
	"testing"
	"twstock/internal/store"
)

func runRefresh(t *testing.T, w *Worker) {
	t.Helper()
	ctx := context.Background()
	if err := w.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		var pending int
		w.S.DB.QueryRow(ctx, `SELECT count(*) FROM jobs WHERE kind='recalculate' AND state IN ('queued','running')`).Scan(&pending)
		if pending == 0 {
			return
		}
		j, err := w.claim(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err = w.step(ctx, j); err != nil {
			t.Fatal(err)
		}
	}
	t.Fatal("automatic analysis did not finish")
}

func seedRefresh(t *testing.T, s *store.Store) {
	t.Helper()
	ctx := context.Background()
	_, err := s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','stock','twse','stock'),('0050','ETF','twse','etf')`)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 25; i++ {
		d := fmt.Sprintf("2026-10-%02d", i)
		_, err = s.DB.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1,true,'test');`, d)
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('2330',$1,100,'twse','test',nextval('data_revision_seq'))`, d)
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.DB.Exec(ctx, `INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES('2330',$1,40,10,15,'finmind',nextval('data_revision_seq'))`, d)
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestAutomaticSourceCorrectionPropagatesToLatest(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	seedRefresh(t, s)
	// A committed change queues once; rolled-back writes cannot enqueue work.
	tx, _ := s.DB.Begin(ctx)
	tx.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('2330','2026-09-30',100,'twse','test',1)`)
	tx.Rollback(ctx)
	var from string
	s.DB.QueryRow(ctx, "SELECT from_date::text FROM analysis_refresh WHERE symbol='2330'").Scan(&from)
	if from != "2026-10-01" {
		t.Fatal("rolled-back source change leaked into queue", from)
	}
	s.DB.Exec(ctx, `INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('0050','2026-10-25',100,'twse','test',1)`)
	var n int
	s.DB.QueryRow(ctx, "SELECT count(*) FROM analysis_refresh").Scan(&n)
	if n != 1 {
		t.Fatal("queue must coalesce by symbol", n)
	}
	runRefresh(t, w)
	var m10, m20 float64
	read := func() {
		t.Helper()
		err := s.DB.QueryRow(ctx, `SELECT (metrics->>'m10')::float8,(metrics->>'m20')::float8 FROM signals WHERE symbol='2330' AND date='2026-10-25' AND profile='finmind' ORDER BY revision DESC LIMIT 1`).Scan(&m10, &m20)
		if err != nil {
			t.Fatal(err)
		}
	}
	read()
	if m10 != .3 || m20 != .3 {
		t.Fatal(m10, m20)
	}
	// Updating an old day must change subsequent windows including latest day.
	if _, err := s.DB.Exec(ctx, `UPDATE broker_daily SET top_buy=140,revision=nextval('data_revision_seq') WHERE symbol='2330' AND date='2026-10-20'`); err != nil {
		t.Fatal(err)
	}
	if err := w.dispatchAnalysisRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	// A second correction after dispatch survives in the durable pending queue.
	if _, err := s.DB.Exec(ctx, `UPDATE prices SET volume=200,revision=nextval('data_revision_seq') WHERE symbol='2330' AND date='2026-10-24'`); err != nil {
		t.Fatal(err)
	}
	s.DB.QueryRow(ctx, "SELECT count(*) FROM analysis_refresh").Scan(&n)
	if n != 1 {
		t.Fatal("lost in-flight correction")
	}
	runRefresh(t, w)
	runRefresh(t, w)
	read()
	if math.Abs(m10-400./1100) > 1e-9 || math.Abs(m20-700./2100) > 1e-9 {
		t.Fatal("latest date left stale", m10, m20)
	}
	var old int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM signals WHERE symbol='2330' AND date='2026-10-25'`).Scan(&old)
	if old < 2 {
		t.Fatal("previous analysis revision lost")
	}
	// Replay of identical canonical values must not schedule another job.
	s.DB.Exec(ctx, `UPDATE broker_daily SET top_buy=top_buy WHERE symbol='2330'`)
	s.DB.QueryRow(ctx, "SELECT count(*) FROM analysis_refresh").Scan(&n)
	if n != 0 {
		t.Fatal("unchanged row scheduled", n)
	}
}

func TestMainRepairOnlyDownloadsMissingStockWindows(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	seedRefresh(t, s)
	s.DB.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES('8299','missing','tpex','stock'),('7777','emerging','emerging','stock')`)
	id, err := QueueMainRepair(ctx, s, "2026-10-25")
	if err != nil {
		t.Fatal(err)
	}
	again, err := QueueMainRepair(ctx, s, "2026-10-25")
	if err != nil || again != id {
		t.Fatal("repair not idempotent", id, again, err)
	}
	var n int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1 AND symbol IN ('2330','0050')`, id).Scan(&n)
	if n != 0 {
		t.Fatal("downloaded complete stock or ETF", n)
	}
	s.DB.QueryRow(ctx, `SELECT count(*) FROM job_items WHERE job_id=$1`, id).Scan(&n)
	if n != 23 {
		t.Fatal("expected 20 bulk prices + 2 missing brokers + emerging fallback", n)
	}
	j, err := (&Worker{S: s}).claim(ctx)
	if err != nil || j.ID != id || !j.Prepared {
		t.Fatal("prepared repair not claimable", j, err)
	}
}
