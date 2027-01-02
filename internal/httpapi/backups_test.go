package httpapi

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/notify"
	"twstock/internal/realtime"
)

// 自動備份: the administrators are told what failed in the morning, and once
// when there has been no backup for too long; a member never is.
func TestNotifyBackups(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	worker := &notify.Worker{S: f.app.S}
	look := func(clock string) []notify.Delivery {
		t.Helper()
		now, err := time.ParseInLocation("2006-01-02 15:04", clock, realtime.Taipei)
		if err != nil {
			t.Fatal(err)
		}
		told := []notify.Delivery{}
		if err = worker.Backups(ctx, now, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	none := func(clock string) {
		t.Helper()
		if got := look(clock); len(got) != 0 {
			t.Fatalf("%s: %+v", clock, got)
		}
	}
	one := func(clock, title string, parts ...string) {
		t.Helper()
		got := look(clock)
		if len(got) != 1 || got[0].UserID != f.uid || got[0].Title != title || got[0].RuleName != "資料庫備份" {
			t.Fatalf("%s: %+v", clock, got)
		}
		for _, part := range parts {
			if !strings.Contains(got[0].Body, part) {
				t.Fatalf("%s: %q is not in %q", clock, part, got[0].Body)
			}
		}
	}
	run := func(kind, state, start, end, reason string, bytes int64) {
		t.Helper()
		f.sql(t, `INSERT INTO backup_runs(kind,state,started_at,finished_at,error,bytes) VALUES($1,$2,($3||'+08')::timestamptz,($4||'+08')::timestamptz,$5,$6)`, kind, state, start, end, reason, bytes)
	}

	// Nothing was ever set up.
	f.sql(t, `UPDATE users SET role='admin' WHERE id=$1`, f.uid)
	none("2027-01-10 09:00")

	run("daily", "done", "2027-01-09 01:30", "2027-01-09 01:31", "", 120_000_000)
	run("weekly", "done", "2027-01-03 09:00", "2027-01-03 10:10", "", 61_200_000_000)
	none("2027-01-10 09:00")

	// It failed and was made half an hour later: no one needs to know.
	run("daily", "failed", "2027-01-10 01:30", "2027-01-10 01:31", "匯出資料庫失敗", 0)
	run("daily", "done", "2027-01-10 02:01", "2027-01-10 02:02", "", 121_000_000)
	none("2027-01-10 09:00")

	// The week's failed each time: told in the morning, once.
	run("weekly", "failed", "2027-01-10 02:03", "2027-01-10 02:10", "備份的硬碟只剩 20 GB，需要 75 GB", 0)
	run("weekly", "failed", "2027-01-10 02:40", "2027-01-10 02:41", "備份的硬碟只剩 19 GB，需要 75 GB", 0)
	none("2027-01-10 05:00")
	one("2027-01-10 08:00", "每週完整備份沒有完成", "只剩 19 GB", "上一次成功是 2027/01/03 10:10（61.2 GB）", "會再試一次")
	none("2027-01-10 08:01")

	// What makes them is not running any more.
	none("2027-01-12 01:00")
	one("2027-01-12 09:00", "已經 2 天沒有新的每日備份", "上一次成功是 2027/01/10 02:02（121 MB）", "硬碟還在")
	one("2027-01-12 21:00", "已經 9 天沒有新的每週完整備份", "2027/01/03")
	none("2027-01-14 09:00")
	// A new one, and then none again.
	run("daily", "done", "2027-01-15 01:30", "2027-01-15 01:31", "", 121_000_000)
	none("2027-01-15 09:00")
	one("2027-01-17 09:00", "已經 2 天沒有新的每日備份", "2027/01/15")

	// Members are not told.
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	run("daily", "failed", "2027-01-18 01:30", "2027-01-18 01:31", "匯出資料庫失敗", 0)
	none("2027-01-18 09:00")
}
