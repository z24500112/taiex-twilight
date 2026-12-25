package httpapi

import (
	"net/http"
)

// A comparison of a strategy's combinations (backtest_batches) is one report
// to its members, with a result for each combination (user, 2026-12-25:
// 「對使用者而言他是一份測試報告 但裡面有18個結果可以讓使用者做策略的比較」).
// Each combination keeps a backtest of its own; the lists show the report in
// their place, and it is shared and commented on as one: its thread is that
// of its first backtest.

// batchShared: whether the comparison bt is shared, every backtest of it.
const batchShared = `(bt.completed_at IS NOT NULL AND EXISTS(SELECT 1 FROM backtest_batch_items i WHERE i.batch_id=bt.id AND i.run_id IS NOT NULL)
	AND NOT EXISTS(SELECT 1 FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id WHERE i.batch_id=bt.id AND b.shared_at IS NULL))`

// batchVisible is who reads the comparison bt, as backtestVisible: its owner
// ($2), and every member while it is shared by an active member.
const batchVisible = `(bt.user_id=$2 OR (` + batchShared + ` AND EXISTS(SELECT 1 FROM users o WHERE o.id=bt.user_id AND o.status='active')))`

// batchRow is the comparison bt of strategy s as a row of a list, its unread
// comments those of member $1.
const batchRow = `jsonb_build_object('batch',bt.id,'name',s.name,'strategy_deleted',s.deleted_at IS NOT NULL,
	'type',(SELECT v.definition->>'type' FROM backtest_batch_items i JOIN strategy_versions v ON v.id=i.version_id WHERE i.batch_id=bt.id ORDER BY i.place LIMIT 1),
	'start',bt.start_date,'end',bt.end_date,'created_at',bt.created_at,'completed',bt.completed_at IS NOT NULL,'cancelled',bt.cancelled_at IS NOT NULL,
	'total',(SELECT count(*) FROM backtest_batch_items i WHERE i.batch_id=bt.id),
	'done',(SELECT count(*) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id WHERE i.batch_id=bt.id AND b.result->'performance'->>'complete'='true'),
	'ended',(SELECT count(*) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id JOIN jobs j ON j.id=b.job_id WHERE i.batch_id=bt.id AND j.state NOT IN ('queued','running','waiting','paused')),
	'best',(SELECT jsonb_build_object('name',i.name,'performance',b.result->'performance') FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id
		WHERE i.batch_id=bt.id AND b.result->'performance'->>'complete'='true' ORDER BY (b.result->'performance'->>'total_return')::float8 DESC,i.place LIMIT 1),
	'shared_at',CASE WHEN ` + batchShared + ` THEN (SELECT max(b.shared_at) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id WHERE i.batch_id=bt.id) END,
	'comments',(SELECT count(*) FROM backtest_batch_items i JOIN backtest_comments c ON c.backtest_id=i.run_id WHERE i.batch_id=bt.id),
	'unread',(SELECT COALESCE(sum(` + unreadComments + `),0) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id WHERE i.batch_id=bt.id))`

// ownBacktests are the member's ($1) backtests as the list shows them, one
// row a comparison, each where its first backtest began.
const ownBacktests = `WITH mine AS (SELECT i.batch_id AS batch,CASE WHEN i.batch_id IS NULL THEN b.id END AS run,min(b.id) AS began
	FROM backtests b JOIN jobs j ON j.id=b.job_id LEFT JOIN backtest_batch_items i ON i.run_id=b.id WHERE b.user_id=$1 GROUP BY 1,2)`

// backtestBatch reads a comparison: GET /backtest-batches/{id}. Its common
// settings are its first combination's; each combination has its backtest,
// that the page reads by itself.
func (s *Server) backtestBatch(w http.ResponseWriter, r *http.Request) {
	rows, err := s.S.JSON(r.Context(), `SELECT `+batchRow+`||jsonb_build_object('owner',u.username,'mine',bt.user_id=$1,
		'strategy',CASE WHEN bt.user_id=$1 AND s.deleted_at IS NULL THEN s.id END,
		'thread',(SELECT i.run_id FROM backtest_batch_items i WHERE i.batch_id=bt.id AND i.run_id IS NOT NULL ORDER BY i.place LIMIT 1),
		'shared_alone',(SELECT count(*) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id WHERE i.batch_id=bt.id AND b.shared_at IS NOT NULL),
		'engine_version',(SELECT max(b.engine_version) FROM backtest_batch_items i JOIN backtests b ON b.id=i.run_id WHERE i.batch_id=bt.id),
		'definition',(SELECT v.definition-'combo'-'sets'-'entry'-'exit' FROM backtest_batch_items i JOIN strategy_versions v ON v.id=i.version_id WHERE i.batch_id=bt.id ORDER BY i.place LIMIT 1),
		'items',(SELECT jsonb_agg(jsonb_build_object('place',i.place,'name',i.name,'combo',v.definition->'combo','run',i.run_id,'state',j.state,'message',j.message,
			'done',j.done,'total',j.total,'performance',b.result->'performance') ORDER BY i.place)
			FROM backtest_batch_items i JOIN strategy_versions v ON v.id=i.version_id LEFT JOIN backtests b ON b.id=i.run_id LEFT JOIN jobs j ON j.id=b.job_id WHERE i.batch_id=bt.id))
		FROM backtest_batches bt JOIN strategies s ON s.id=bt.strategy_id JOIN users u ON u.id=bt.user_id
		WHERE bt.id=$4 AND ($3 OR `+batchVisible+`)`, user(r).ID, user(r).ID, user(r).admin(), pathID(r))
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這份組合比較報告")
		return
	}
	write(w, 200, rows[0])
}

// shareBacktestBatch shares a finished comparison with every member, or
// stops: PUT /backtest-batches/{id}/sharing {shared}, all its backtests as
// one. Sharing again keeps the first time.
func (s *Server) shareBacktestBatch(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Shared *bool `json:"shared"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.Shared == nil {
		fail(w, 400, "請指定是否分享")
		return
	}
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	var finished bool
	rows, err := s.S.JSON(ctx, `SELECT jsonb_build_object('finished',completed_at IS NOT NULL) FROM backtest_batches WHERE id=$1 AND user_id=$2`, id, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這份組合比較報告")
		return
	}
	if finished, _ = rows[0]["finished"].(bool); !finished && *b.Shared {
		fail(w, 409, "所有組合都回測完成後才能分享")
		return
	}
	if _, err = s.S.DB.Exec(ctx, `UPDATE backtests b SET shared_at=CASE WHEN $3 THEN COALESCE(b.shared_at,now()) END
		FROM backtest_batch_items i WHERE i.run_id=b.id AND i.batch_id=$1 AND b.user_id=$2`, id, uid, *b.Shared); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]bool{"shared": *b.Shared})
}
