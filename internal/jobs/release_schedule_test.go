package jobs

import (
	"context"
	"github.com/jackc/pgx/v5"
	"testing"
	"time"
)

func TestReleaseScheduleDueRestartAndCoreGate(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	w := &Worker{S: s}
	loc, _ := time.LoadLocation("Asia/Taipei")
	at := func(clock string) time.Time {
		t, _ := time.ParseInLocation("2006-01-02 15:04", "2026-11-11 "+clock, loc)
		return t
	}
	_, e := s.DB.Exec(ctx, `UPDATE settings SET value='"2026-11-11"' WHERE key='dataset-release-epoch';INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-11-11',true,'test')`)
	if e != nil {
		t.Fatal(e)
	}
	count := func(q string) int {
		var n int
		if e := s.DB.QueryRow(ctx, q).Scan(&n); e != nil {
			t.Fatal(e)
		}
		return n
	}
	if e = w.scheduleReleases(ctx, at("17:39")); e != nil {
		t.Fatal(e)
	}
	if count("SELECT count(*) FROM jobs WHERE kind='daily'") != 0 {
		t.Fatal("premature core")
	}
	if e = w.scheduleReleases(ctx, at("17:40")); e != nil {
		t.Fatal(e)
	}
	var root int64
	if e = s.DB.QueryRow(ctx, "SELECT id FROM jobs WHERE kind='daily'").Scan(&root); e != nil {
		t.Fatal(e)
	}
	tx, _ := s.DB.Begin(ctx)
	if e = w.prepareDailyItems(ctx, tx, job{ID: root, Kind: "daily", Params: Params{Purpose: "release-daily", Start: "2026-11-11", End: "2026-11-11"}}, nil, true); e != nil {
		tx.Rollback(ctx)
		t.Fatal(e)
	}
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
	for i := 0; i < 2; i++ {
		if e = w.scheduleReleases(ctx, at("17:40")); e != nil {
			t.Fatal(e)
		}
	}
	if count(`SELECT count(*) FROM jobs WHERE params->'datasets'='["TaiwanStockPrice"]'`) != 1 || count(`SELECT count(*) FROM jobs WHERE params->'datasets'='["TaiwanStockInstitutionalInvestorsBuySell"]'`) != 0 {
		t.Fatal("timing/restart duplicated")
	}
	if _, e = s.DB.Exec(ctx, "UPDATE jobs SET state='completed' WHERE id<>$1", root); e != nil {
		t.Fatal(e)
	}
	// Future releases must block a root even if early prices have finished.
	w.Lane = "download"
	if j, e := w.claim(ctx); e != pgx.ErrNoRows && j.ID == root {
		t.Fatal("root claimed before future releases")
	}
	if e = w.scheduleReleases(ctx, at("21:10")); e != nil {
		t.Fatal(e)
	}
	if count("SELECT count(*) FROM jobs WHERE stage='core' AND kind='datasets'") != 4 || count("SELECT count(*) FROM jobs WHERE stage='core' AND kind='official'") != 1 {
		t.Fatal("core release count")
	}
	if e = w.advancePipelines(ctx); e != nil {
		t.Fatal(e)
	}
	if count("SELECT count(*) FROM jobs WHERE stage='analysis'") != 0 {
		t.Fatal("early analysis")
	}
	_, e = s.DB.Exec(ctx, "UPDATE jobs SET state='completed' WHERE pipeline_id=$1", root)
	if e != nil {
		t.Fatal(e)
	}
	if e = w.scheduleReleases(ctx, at("23:41")); e != nil {
		t.Fatal(e)
	}
	for i := 0; i < 2; i++ {
		if e = w.advancePipelines(ctx); e != nil {
			t.Fatal(e)
		}
	}
	if count("SELECT count(*) FROM jobs WHERE stage='analysis'") != 1 || count("SELECT count(*) FROM jobs WHERE stage='quality'") != 1 {
		t.Fatal("successor exactly once")
	}
}
