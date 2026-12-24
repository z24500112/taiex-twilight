package research

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
)

// nextOfBatches starts the next combination of each comparison none of
// whose backtests is still to run: one of a comparison is in the queue at a
// time, so other members' backtests come between.
func (w Worker) nextOfBatches(ctx context.Context) error {
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT b.id,b.user_id,b.start_date::text,b.end_date::text,b.fill_missing,b.cancelled_at IS NOT NULL FROM backtest_batches b
			WHERE b.completed_at IS NULL AND NOT EXISTS(SELECT 1 FROM backtest_batch_items i JOIN backtests r ON r.id=i.run_id JOIN jobs j ON j.id=r.job_id
				WHERE i.batch_id=b.id AND j.state IN ('queued','running','waiting','paused')) ORDER BY b.id FOR UPDATE OF b SKIP LOCKED`)
		if err != nil {
			return err
		}
		type batch struct {
			id, user        int64
			start, end      string
			fill, cancelled bool
		}
		list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (b batch, err error) {
			return b, row.Scan(&b.id, &b.user, &b.start, &b.end, &b.fill, &b.cancelled)
		})
		if err != nil {
			return err
		}
		for _, b := range list {
			var place int
			var version int64
			err = pgx.ErrNoRows
			if !b.cancelled {
				err = tx.QueryRow(ctx, `SELECT place,version_id FROM backtest_batch_items WHERE batch_id=$1 AND run_id IS NULL ORDER BY place LIMIT 1`, b.id).Scan(&place, &version)
			}
			if errors.Is(err, pgx.ErrNoRows) {
				if _, err = tx.Exec(ctx, `UPDATE backtest_batches SET completed_at=now() WHERE id=$1`, b.id); err != nil {
					return err
				}
				continue
			}
			if err != nil {
				return err
			}
			run, _, err := QueueBacktest(ctx, tx, b.user, version, b.start, b.end, b.fill)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `UPDATE backtest_batch_items SET run_id=$3 WHERE batch_id=$1 AND place=$2`, b.id, place, run); err != nil {
				return err
			}
		}
		return nil
	})
}

// QueueBacktest records a backtest of a version and its job.
func QueueBacktest(ctx context.Context, tx pgx.Tx, user, version int64, start, end string, fill bool) (run, job int64, err error) {
	if err = tx.QueryRow(ctx, `INSERT INTO backtests(user_id,version_id,start_date,end_date,engine_version) VALUES($1,$2,$3::text::date,$4::text::date,$5) RETURNING id`, user, version, start, end, EngineVersion).Scan(&run); err != nil {
		return
	}
	params, _ := json.Marshal(map[string]any{"run_id": run, "fill_missing": fill, "start": start, "end": end})
	if err = tx.QueryRow(ctx, `INSERT INTO jobs(kind,params,created_by,message) VALUES('backtest',$1,$2,'等待資料檢查與回測') RETURNING id`, params, user).Scan(&job); err != nil {
		return
	}
	_, err = tx.Exec(ctx, `UPDATE backtests SET job_id=$1 WHERE id=$2`, job, run)
	return
}

// sharePool gives a comparison's backtest the screening another of the same
// comparison finished: the same template, as published, over the same days
// by the same engine selects the same stocks. False when there is none.
func (w Worker) sharePool(ctx context.Context, rid int64) (bool, error) {
	shared := false
	err := pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		var from int64
		err := tx.QueryRow(ctx, `SELECT o.id FROM backtests b JOIN strategy_versions v ON v.id=b.version_id JOIN backtest_batch_items i ON i.run_id=b.id
			JOIN backtest_batch_items k ON k.batch_id=i.batch_id AND k.run_id<>b.id JOIN backtests o ON o.id=k.run_id JOIN strategy_versions u ON u.id=o.version_id
			JOIN backtest_pools p ON p.run_id=o.id AND p.completed_at IS NOT NULL
			WHERE b.id=$1 AND o.start_date=b.start_date AND o.end_date=b.end_date AND o.engine_version=b.engine_version
			AND u.definition->'screen'->'definition'=v.definition->'screen'->'definition' ORDER BY o.id LIMIT 1`, rid).Scan(&from)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `DELETE FROM backtest_screen_stocks WHERE run_id=$1`, rid); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO backtest_screen_stocks(run_id,symbol,matched,unknown) SELECT $1,symbol,matched,unknown FROM backtest_screen_stocks WHERE run_id=$2`, rid, from); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO backtest_pools(run_id,days,completed_at) SELECT $1,days,now() FROM backtest_pools WHERE run_id=$2
			ON CONFLICT(run_id) DO UPDATE SET days=excluded.days,completed_at=excluded.completed_at`, rid, from); err != nil {
			return err
		}
		shared = true
		return nil
	})
	return shared, err
}
