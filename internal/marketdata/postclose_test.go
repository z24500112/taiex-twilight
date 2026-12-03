package marketdata

import (
	"context"
	"github.com/jackc/pgx/v5"
	"testing"
	"time"
)

func TestPostcloseMarketSharedItemAndRelease(t *testing.T) {
	s := testStore(t)
	w := Worker{S: s}
	ctx := context.Background()
	first := time.Date(2090, 11, 17, 17, 40, 0, 0, Taipei)
	date := first.Format("2006-01-02")
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	task := func(day string) Task { return Task{Product: "TAIEX", Dataset: activityDataset, Start: day, End: day} }
	backlog, e := w.Queue(ctx, "initial-market-activity-v1", date, []Task{task("2090-11-16"), task(date)}, nil)
	if e != nil {
		t.Fatal(e)
	}
	exec(`INSERT INTO postclose_days(day,starts_at) VALUES($1,$2)`, date, first)
	exec(`INSERT INTO postclose_releases(day,source,dataset,name,due_at) VALUES($1,'market',$2,'指數分鐘量',$3)`, date, activityDataset, first)
	work, err := w.claimAt(ctx, first)
	if err != nil || work.Job != backlog {
		t.Fatal("idle market lane", work, err)
	}
	exec("UPDATE job_items SET state='pending',lease_until=NULL,attempts=0 WHERE id=$1", work.ID)
	for n := 0; n < 2; n++ {
		id, err := w.Queue(ctx, activityDataset, date, []Task{task(date)}, nil)
		if err != nil || id != backlog {
			t.Fatal(id, err)
		}
	}
	exec(`UPDATE jobs SET state='paused' WHERE id=$1`, backlog)
	if _, e = w.claimAt(ctx, first); e != pgx.ErrNoRows {
		t.Fatal(e)
	}
	exec(`UPDATE jobs SET state='queued' WHERE id=$1`, backlog)
	got, e := w.claimAt(ctx, first)
	if e != nil || got.Start != date || got.Job != backlog {
		t.Fatal(got, e)
	}
	exec(`UPDATE job_items SET state='completed' WHERE id=$1`, got.ID)
	var state string
	if e = s.DB.QueryRow(ctx, `SELECT state FROM postclose_release_status WHERE day=$1`, date).Scan(&state); e != nil || state != "completed" {
		t.Fatal(state, e)
	}
	got, e = w.claimAt(ctx, first)
	if e != nil || got.Start != "2090-11-16" || got.Attempt != 1 {
		t.Fatal(got, e)
	}
}
