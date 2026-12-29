package httpapi

import (
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
)

// deleteBacktest removes one of the member's backtests for good, with its
// snapshot, steps, trades and comments (user, 2026-12-30): DELETE
// /backtests/{id}. One still queued or running is not deleted, nor one of a
// comparison that is not over. The last backtest of a comparison takes the
// comparison with it. Its job stays in 資料中心's list, without the result.
func (s *Server) deleteBacktest(w http.ResponseWriter, r *http.Request) {
	ctx, id := r.Context(), pathID(r)
	busy := false
	err := pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		var job, batch *int64
		var active, comparing bool
		if err := tx.QueryRow(ctx, `SELECT b.job_id,i.batch_id,COALESCE(j.state IN ('queued','running','waiting'),false),bt.id IS NOT NULL AND bt.completed_at IS NULL AND bt.cancelled_at IS NULL
			FROM backtests b LEFT JOIN jobs j ON j.id=b.job_id LEFT JOIN backtest_batch_items i ON i.run_id=b.id LEFT JOIN backtest_batches bt ON bt.id=i.batch_id
			WHERE b.id=$1 AND b.user_id=$2 FOR UPDATE OF b`, id, user(r).ID).Scan(&job, &batch, &active, &comparing); err != nil {
			return err
		}
		if job != nil {
			// A worker takes a job by changing its row: this one waits for it.
			if err := tx.QueryRow(ctx, `SELECT state IN ('queued','running','waiting') FROM jobs WHERE id=$1 FOR UPDATE`, *job).Scan(&active); err != nil {
				return err
			}
		}
		if busy = active || comparing; busy {
			return nil
		}
		for _, table := range []string{"backtest_bars", "backtest_inputs", "backtest_steps"} {
			if _, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE run_id=$1`, id); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM backtests WHERE id=$1`, id); err != nil {
			return err
		}
		if job != nil {
			// There is nothing left to run again.
			if _, err := tx.Exec(ctx, `UPDATE jobs SET state=CASE WHEN state='completed' THEN state ELSE 'cancelled' END,message='回測結果已刪除',params=params-'run_id',report='{}',updated_at=now() WHERE id=$1`, *job); err != nil {
				return err
			}
		}
		if batch != nil {
			_, err := tx.Exec(ctx, `DELETE FROM backtest_batches b WHERE b.id=$1 AND NOT EXISTS(SELECT 1 FROM backtest_batch_items i WHERE i.batch_id=b.id AND i.run_id IS NOT NULL)`, *batch)
			return err
		}
		return nil
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		fail(w, 404, "找不到這個回測")
	case err != nil:
		s.dbError(w, err)
	case busy:
		fail(w, 409, "回測還在計算，等它結束後才能刪除")
	default:
		write(w, 200, map[string]bool{"ok": true})
	}
}
