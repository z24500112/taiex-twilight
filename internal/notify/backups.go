package notify

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/realtime"
)

// BackupName is what 通知紀錄 calls a notice of the automatic backups (user,
// 2027-01-02; scripts/backup/backup.sh makes them).
const BackupName = "資料庫備份"

const (
	// backupFrom and backupUntil are the hours the administrators are told in:
	// the backups are made in the night.
	backupFrom, backupUntil = 8, 22
	// backupTries is how long a failed backup is tried again for by itself.
	backupTries = 2 * time.Hour
)

// backupKinds are the two backups and how long there may be none of each.
var backupKinds = []struct {
	kind, name, next string
	within           time.Duration
}{
	{"daily", "每日備份", "今晚 01:30 會再試一次。", 50 * time.Hour},
	{"weekly", "每週完整備份", "今晚凌晨 2 點會再試一次。", 9 * 24 * time.Hour},
}

// Backups tells the administrators of a backup that failed, and once when
// there has been none for too long: the one that makes them may not be
// running at all. Before the first backup there is nothing to tell.
func (w *Worker) Backups(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	now = now.In(realtime.Taipei)
	if now.Hour() < backupFrom || now.Hour() >= backupUntil {
		return nil
	}
	for _, k := range backupKinds {
		var first time.Time
		var last *time.Time
		var bytes int64
		err := w.S.DB.QueryRow(ctx, `SELECT min(started_at),max(finished_at) FILTER (WHERE state='done'),
			COALESCE((SELECT bytes FROM backup_runs WHERE kind=$1 AND state='done' ORDER BY finished_at DESC LIMIT 1),0)
			FROM backup_runs WHERE kind=$1 HAVING count(*)>0`, k.kind).Scan(&first, &last, &bytes)
		if err == pgx.ErrNoRows {
			continue
		}
		if err != nil {
			return err
		}
		before := "之前還沒有成功過。"
		if last != nil {
			before = fmt.Sprintf("上一次成功是 %s（%s）。", last.In(realtime.Taipei).Format("2006/01/02 15:04"), sizeText(bytes))
		}
		// Claimed first: told once, even if the push then fails. One that was
		// made after all is not told of.
		var reason string
		err = w.S.DB.QueryRow(ctx, `WITH told AS (UPDATE backup_runs SET told_at=now() WHERE kind=$1 AND state='failed' AND told_at IS NULL AND finished_at<$2 RETURNING id,started_at,error)
			SELECT error FROM told WHERE started_at>COALESCE($3::timestamptz,'-infinity') ORDER BY id DESC LIMIT 1`, k.kind, now.Add(-backupTries), last).Scan(&reason)
		if err != nil && err != pgx.ErrNoRows {
			return err
		}
		if err == nil {
			if err = w.tellBackup(ctx, now, k.name+"沒有完成", reason+"。\n"+before+"\n"+k.next, deliver); err != nil {
				return err
			}
			continue
		}
		since := first
		if last != nil {
			since = *last
		}
		if now.Sub(since) < k.within {
			continue
		}
		var claimed bool
		err = w.S.DB.QueryRow(ctx, `INSERT INTO backup_notices(kind,since) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING true`, k.kind, since).Scan(&claimed)
		if err == pgx.ErrNoRows {
			continue
		}
		if err != nil {
			return err
		}
		if err = w.tellBackup(ctx, now, fmt.Sprintf("已經 %d 天沒有新的%s", int(now.Sub(since)/(24*time.Hour)), k.name),
			before+"\n請確認 Docker 開著，而且放備份的硬碟還在。", deliver); err != nil {
			return err
		}
	}
	return nil
}

func (w *Worker) tellBackup(ctx context.Context, now time.Time, title, body string, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := w.S.DB.Query(ctx, `SELECT id FROM users WHERE status='active' AND role='admin' ORDER BY id`)
	if err != nil {
		return err
	}
	admins, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	for _, admin := range admins {
		kinds, err := ReachableKinds(ctx, w.S, admin)
		if err != nil {
			return err
		}
		if _, err = deliver(ctx, Delivery{UserID: admin, RuleName: BackupName, Date: now.Format(time.DateOnly), DataAt: now, Title: cut(title, 80), Body: cut(body, bodyMax), Kinds: kinds}); err != nil {
			return err
		}
	}
	return nil
}

func sizeText(bytes int64) string {
	if bytes < 1e9 {
		return fmt.Sprintf("%.0f MB", float64(bytes)/1e6)
	}
	return fmt.Sprintf("%.1f GB", float64(bytes)/1e9)
}
