package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"twstock/internal/research"
)

// Shared backtests and their discussion. The owner switches sharing on
// (PUT /backtests/{id}/sharing); every active member then reads the whole
// result, copies its version into their own strategies and comments on it.
// A comment's author or the backtest's owner deletes it. A member follows
// their own backtests and those they commented on: others' comments newer
// than their last read are unread.

// unreadComments counts the unread comments of backtest b for member $1.
const unreadComments = `(CASE WHEN b.user_id=$1 OR EXISTS(SELECT 1 FROM backtest_comments m WHERE m.backtest_id=b.id AND m.user_id=$1)
	THEN (SELECT count(*) FROM backtest_comments c WHERE c.backtest_id=b.id AND c.user_id<>$1
		AND c.created_at>COALESCE((SELECT x.read_at FROM backtest_comment_reads x WHERE x.user_id=$1 AND x.backtest_id=b.id),'-infinity'))
	ELSE 0 END)`

// maxComment is the longest comment, in characters.
const maxComment = 2000

// sharedBacktestList lists the backtests other active members share, a shared
// comparison as one row: GET /shared/backtests.
func (s *Server) sharedBacktestList(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `WITH theirs AS (SELECT b.id,b.shared_at,(SELECT bt.id FROM backtest_batch_items i JOIN backtest_batches bt ON bt.id=i.batch_id
			WHERE i.run_id=b.id AND `+batchShared+`) AS batch FROM backtests b JOIN users u ON u.id=b.user_id JOIN jobs j ON j.id=b.job_id
			WHERE b.shared_at IS NOT NULL AND b.user_id<>$1 AND u.status='active'),
		listed AS (SELECT batch,CASE WHEN batch IS NULL THEN id END AS run,max(shared_at) AS at,max(id) AS last FROM theirs GROUP BY 1,2)
		SELECT CASE WHEN l.batch IS NOT NULL THEN (SELECT `+batchRow+`||jsonb_build_object('owner',u.username)
			FROM backtest_batches bt JOIN strategies s ON s.id=bt.strategy_id JOIN users u ON u.id=bt.user_id WHERE bt.id=l.batch)
		ELSE (SELECT jsonb_build_object('id',b.id,'name',s.name,'version',v.version,'combo',v.definition->'combo'->>'name','type',v.definition->>'type',
		'start',b.start_date,'end',b.end_date,'owner',u.username,'shared_at',b.shared_at,'state',j.state,
		'performance',b.result->'performance','comments',(SELECT count(*) FROM backtest_comments c WHERE c.backtest_id=b.id),'unread',`+unreadComments+`)
		FROM backtests b JOIN users u ON u.id=b.user_id JOIN strategy_versions v ON v.id=b.version_id JOIN strategies s ON s.id=v.strategy_id JOIN jobs j ON j.id=b.job_id
		WHERE b.id=l.run) END FROM listed l ORDER BY l.at DESC,l.last DESC LIMIT 500`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items})
}

// copyBacktestStrategy saves the version a backtest ran as a new strategy
// draft of the member's: POST /backtests/{id}/copy-strategy. It reads what
// the member may read (their own backtests and shared ones) and never
// touches the strategy the version belongs to.
func (s *Server) copyBacktestStrategy(w http.ResponseWriter, r *http.Request) {
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	var raw []byte
	var name, owner string
	var version int
	var ownerID int64
	err := s.S.DB.QueryRow(ctx, `SELECT v.definition,s.name,v.version,b.user_id,u.username FROM backtests b
		JOIN strategy_versions v ON v.id=b.version_id JOIN strategies s ON s.id=v.strategy_id JOIN users u ON u.id=b.user_id
		WHERE b.id=$1 AND `+backtestVisible, id, uid).Scan(&raw, &name, &version, &ownerID, &owner)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, sharedBacktests.notFound)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	var d research.Definition
	if err = json.Unmarshal(raw, &d); err != nil {
		fail(w, 400, "回測版本的內容無法讀取")
		return
	}
	// A combination goes by its own name: its version number tells the member nothing.
	of := fmt.Sprintf("%s v%d", name, version)
	if d.Combo != nil && d.Combo.Name != "" {
		of = d.Combo.Name
	}
	copyName := fmt.Sprintf("%s（回測 #%d）", of, id)
	if ownerID != uid {
		copyName = fmt.Sprintf("%s（回測 #%d，複製自 %s）", of, id, owner)
	}
	sid, err := s.copyStrategyTx(ctx, uid, copyName, d, strategySource{owner: ownerID, ownerName: owner, run: id})
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 201, map[string]any{"id": sid, "name": clip(copyName, 100)})
}

// backtestComments reads a backtest's comments and marks them read:
// GET /backtests/{id}/comments. Its owner reads them while it is not shared
// too; nobody adds one then.
func (s *Server) backtestComments(w http.ResponseWriter, r *http.Request) {
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	var owner int64
	var shared bool
	err := s.S.DB.QueryRow(ctx, `SELECT b.user_id,b.shared_at IS NOT NULL FROM backtests b WHERE b.id=$1 AND `+backtestReadable, id, uid, user(r).admin()).Scan(&owner, &shared)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, sharedBacktests.notFound)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',c.id,'user',u.username,'body',c.body,'created_at',c.created_at,
		'mine',c.user_id=$2,'can_delete',c.user_id=$2 OR $3::bigint=$2)
		FROM backtest_comments c JOIN users u ON u.id=c.user_id WHERE c.backtest_id=$1 ORDER BY c.id`, id, uid, owner)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if _, err = s.S.DB.Exec(ctx, `INSERT INTO backtest_comment_reads(user_id,backtest_id,read_at) VALUES($1,$2,now())
		ON CONFLICT(user_id,backtest_id) DO UPDATE SET read_at=now()`, uid, id); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "open": shared})
}

// addBacktestComment comments on a shared backtest:
// POST /backtests/{id}/comments {body}.
func (s *Server) addBacktestComment(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Body string `json:"body"`
	}
	if !decode(w, r, &b) {
		return
	}
	body := strings.TrimSpace(strings.ReplaceAll(b.Body, "\r\n", "\n"))
	if n := utf8.RuneCountInString(body); n == 0 || n > maxComment {
		fail(w, 400, fmt.Sprintf("留言需為1～%d字", maxComment))
		return
	}
	ctx, uid, id := r.Context(), user(r).ID, pathID(r)
	var shared bool
	err := s.S.DB.QueryRow(ctx, `SELECT b.shared_at IS NOT NULL FROM backtests b WHERE b.id=$1 AND `+backtestVisible, id, uid).Scan(&shared)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, sharedBacktests.notFound)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if !shared {
		fail(w, 409, "這份回測沒有分享，不能留言")
		return
	}
	items, err := s.S.JSON(ctx, `WITH c AS (INSERT INTO backtest_comments(backtest_id,user_id,body) VALUES($1,$2,$3) RETURNING *)
		SELECT jsonb_build_object('id',c.id,'user',u.username,'body',c.body,'created_at',c.created_at,'mine',true,'can_delete',true)
		FROM c JOIN users u ON u.id=c.user_id`, id, uid, body)
	if err != nil {
		s.dbError(w, err)
		return
	}
	// The member has read the thread up to their own comment.
	s.S.DB.Exec(ctx, `INSERT INTO backtest_comment_reads(user_id,backtest_id,read_at) VALUES($1,$2,now())
		ON CONFLICT(user_id,backtest_id) DO UPDATE SET read_at=now()`, uid, id)
	write(w, 201, items[0])
}

// deleteBacktestComment deletes a comment: DELETE /backtest-comments/{id},
// by its author or the backtest's owner.
func (s *Server) deleteBacktestComment(w http.ResponseWriter, r *http.Request) {
	result, err := s.S.DB.Exec(r.Context(), `DELETE FROM backtest_comments c USING backtests b
		WHERE c.id=$1 AND b.id=c.backtest_id AND (c.user_id=$2 OR b.user_id=$2)`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if result.RowsAffected() == 0 {
		fail(w, 404, "找不到留言，或你不能刪除這則留言")
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// unreadBacktestComments is how many comments the member has not read:
// GET /backtest-comments/unread, in all and by backtest.
func (s *Server) unreadBacktestComments(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('backtest_id',x.id,'unread',x.unread) FROM (
		SELECT b.id,`+unreadComments+` AS unread FROM backtests b
		WHERE (b.user_id=$1 OR EXISTS(SELECT 1 FROM backtest_comments m WHERE m.backtest_id=b.id AND m.user_id=$1))
		AND (b.user_id=$1 OR (b.shared_at IS NOT NULL AND EXISTS(SELECT 1 FROM users o WHERE o.id=b.user_id AND o.status='active')))) x
		WHERE x.unread>0 ORDER BY x.id DESC`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	total := 0
	for _, item := range items {
		if n, ok := item["unread"].(float64); ok {
			total += int(n)
		}
	}
	write(w, 200, map[string]any{"total": total, "items": items})
}
