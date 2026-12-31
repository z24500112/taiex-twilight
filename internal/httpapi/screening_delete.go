package httpapi

import (
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
)

// deleteScreening removes one of the member's 快速選股 records for good, with
// every stock it judged (user, 2026-12-31: a year of the whole market takes
// about 2 GB): DELETE /screening-runs/{id}. One still queued or running is
// not deleted, nor one a refinement still being judged comes from. A finished
// refinement stays. Its job stays in 資料中心's list, without the result, and
// a 選股範本 that runs by itself does not run the day again.
func (s *Server) deleteScreening(w http.ResponseWriter, r *http.Request) {
	s.deleteRun(w, r, false, "找不到這筆選股紀錄", "選股還在計算，等它結束後才能刪除")
}

// deletePineScreening is the same of a scan of Pine 選股器 (user, 2027-01-01):
// DELETE /pine-screening-runs/{id}.
func (s *Server) deletePineScreening(w http.ResponseWriter, r *http.Request) {
	s.deleteRun(w, r, true, "找不到這次掃描", "掃描還在進行，等它結束後才能刪除")
}

func (s *Server) deleteRun(w http.ResponseWriter, r *http.Request, pine bool, absent, busy string) {
	ctx, id := r.Context(), pathID(r)
	active, refining := false, false
	err := pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		var job *int64
		if err := tx.QueryRow(ctx, `SELECT job_id FROM screening_runs WHERE id=$1 AND user_id=$2 AND (definition ? 'pine')=$3 FOR UPDATE`, id, user(r).ID, pine).Scan(&job); err != nil {
			return err
		}
		if job != nil {
			// A worker takes a job by changing its row: this one waits for it.
			if err := tx.QueryRow(ctx, `SELECT state IN ('queued','running','waiting') FROM jobs WHERE id=$1 FOR UPDATE`, *job).Scan(&active); err != nil {
				return err
			}
		}
		if active {
			return nil
		}
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM screening_runs c JOIN jobs j ON j.id=c.job_id WHERE c.parent_run_id=$1 AND j.state IN ('queued','running','waiting','paused'))`, id).Scan(&refining); err != nil || refining {
			return err
		}
		for _, table := range []string{"screening_results", "screening_run_days"} {
			if _, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE run_id=$1`, id); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM screening_runs WHERE id=$1`, id); err != nil {
			return err
		}
		if job != nil {
			// There is nothing left to run again.
			_, err := tx.Exec(ctx, `UPDATE jobs SET state=CASE WHEN state='completed' THEN state ELSE 'cancelled' END,message='選股結果已刪除',params=params-'run_id',report='{}',updated_at=now() WHERE id=$1`, *job)
			return err
		}
		return nil
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		fail(w, 404, absent)
	case err != nil:
		s.dbError(w, err)
	case active:
		fail(w, 409, busy)
	case refining:
		fail(w, 409, "從這筆結果做的二次篩選還在計算，等它結束後才能刪除")
	default:
		write(w, 200, map[string]bool{"ok": true})
	}
}
