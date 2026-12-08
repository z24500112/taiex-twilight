package httpapi

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"
)

var errWatchGroupUnavailable = errors.New("群組不存在或不屬於目前會員，請重新選擇群組")

func lockWatch(ctx context.Context, tx pgx.Tx, uid int64) error {
	_, e := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('watch:'||$1::bigint::text,0))", uid)
	return e
}
func watchGroupsFor(ctx context.Context, tx pgx.Tx, uid int64, ids []int64) ([]int64, error) {
	if e := lockWatch(ctx, tx, uid); e != nil {
		return nil, e
	}
	if ids == nil {
		var id int64
		e := tx.QueryRow(ctx, "SELECT id FROM watchlist_groups WHERE user_id=$1 AND is_default", uid).Scan(&id)
		return []int64{id}, e
	}
	if len(ids) == 0 || len(ids) > 50 {
		return nil, fmt.Errorf("請至少選擇一個群組，最多50組")
	}
	uniq := map[int64]bool{}
	valid := []int64{}
	for _, id := range ids {
		if !uniq[id] {
			uniq[id] = true
			valid = append(valid, id)
		}
	}
	var n int
	e := tx.QueryRow(ctx, "SELECT count(*) FROM watchlist_groups WHERE user_id=$1 AND id=ANY($2)", uid, valid).Scan(&n)
	if e != nil {
		return nil, e
	}
	if n != len(valid) {
		return nil, errWatchGroupUnavailable
	}
	return valid, nil
}

var errWatchGroupLimit = errors.New("每位會員最多50個群組")

// watchGroupName trims a group name and reports whether it fits the 1–50
// characters the table allows.
func watchGroupName(name string) (string, bool) {
	name = strings.TrimSpace(name)
	n := utf8.RuneCountInString(name)
	return name, n >= 1 && n <= 50
}

// createWatchGroup adds one of the member's groups inside a transaction that
// already holds lockWatch. A taken name fails the insert, which aborts the
// transaction: the caller answers and rolls back.
func createWatchGroup(ctx context.Context, tx pgx.Tx, uid int64, name string, position int) (int64, error) {
	var n int
	if e := tx.QueryRow(ctx, "SELECT count(*) FROM watchlist_groups WHERE user_id=$1", uid).Scan(&n); e != nil {
		return 0, e
	}
	if n >= 50 {
		return 0, errWatchGroupLimit
	}
	var id int64
	e := tx.QueryRow(ctx, "INSERT INTO watchlist_groups(user_id,name,position) VALUES($1,$2,$3) RETURNING id", uid, name, position).Scan(&id)
	return id, e
}

// addWatchMembers puts every symbol in every group and keeps what is already
// there: nothing is removed. It returns how many symbols were new to at least
// one of the groups.
func addWatchMembers(ctx context.Context, tx pgx.Tx, uid int64, groups []int64, symbols []string) (int, error) {
	var added int
	e := tx.QueryRow(ctx, `WITH ins AS(INSERT INTO watchlist_group_members(user_id,group_id,symbol) SELECT $1,g,s FROM unnest($2::bigint[])g CROSS JOIN unnest($3::text[])s ON CONFLICT DO NOTHING RETURNING symbol) SELECT count(DISTINCT symbol) FROM ins`, uid, groups, symbols).Scan(&added)
	return added, e
}

func (s *Server) watchGroups(w http.ResponseWriter, r *http.Request) {
	uid := user(r).ID
	if r.Method == "GET" {
		rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',g.id,'name',g.name,'position',g.position,'is_default',g.is_default,'count',count(m.symbol),'symbols',COALESCE(jsonb_agg(m.symbol ORDER BY m.symbol) FILTER(WHERE m.symbol IS NOT NULL),'[]')) FROM watchlist_groups g LEFT JOIN watchlist_group_members m ON m.group_id=g.id AND m.user_id=g.user_id WHERE g.user_id=$1 GROUP BY g.id ORDER BY g.position,g.id`, uid)
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"items": rows})
		return
	}
	var b struct {
		Name     string `json:"name"`
		Position int    `json:"position"`
	}
	if r.Method != "DELETE" {
		if !decode(w, r, &b) {
			return
		}
		var ok bool
		if b.Name, ok = watchGroupName(b.Name); !ok || b.Position < 0 || b.Position > 10000 {
			fail(w, 400, "名稱限1～50字，順序限0～10000")
			return
		}
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	if e = lockWatch(r.Context(), tx, uid); e != nil {
		s.dbError(w, e)
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if r.Method == "POST" {
		id, e = createWatchGroup(r.Context(), tx, uid, b.Name, b.Position)
		if errors.Is(e, errWatchGroupLimit) {
			fail(w, 400, e.Error())
			return
		}
	} else {
		var def bool
		e = tx.QueryRow(r.Context(), "SELECT is_default FROM watchlist_groups WHERE user_id=$1 AND id=$2 FOR UPDATE", uid, id).Scan(&def)
		if e != nil {
			fail(w, 404, "找不到群組")
			return
		}
		if r.Method == "DELETE" {
			if def {
				fail(w, 400, "預設群組不可刪除")
				return
			}
			_, e = tx.Exec(r.Context(), `INSERT INTO watchlist_group_members(user_id,group_id,symbol) SELECT $1,g.id,m.symbol FROM watchlist_group_members m CROSS JOIN watchlist_groups g WHERE m.user_id=$1 AND m.group_id=$2 AND g.user_id=$1 AND g.is_default AND NOT EXISTS(SELECT 1 FROM watchlist_group_members other WHERE other.user_id=$1 AND other.symbol=m.symbol AND other.group_id<>$2) ON CONFLICT DO NOTHING`, uid, id)
			if e == nil {
				_, e = tx.Exec(r.Context(), "DELETE FROM watchlist_groups WHERE user_id=$1 AND id=$2", uid, id)
			}
		} else {
			_, e = tx.Exec(r.Context(), "UPDATE watchlist_groups SET name=$3,position=$4 WHERE user_id=$1 AND id=$2", uid, id, b.Name, b.Position)
		}
	}
	if e != nil {
		fail(w, 409, "群組名稱重複或儲存失敗")
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"id": id, "ok": true})
}
func (s *Server) watchGroupMembership(w http.ResponseWriter, r *http.Request) {
	var b struct {
		GroupIDs []int64 `json:"group_ids"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.GroupIDs == nil {
		fail(w, 400, "請提供群組選擇")
		return
	}
	uid := user(r).ID
	symbol := r.PathValue("symbol")
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	ids, e := watchGroupsFor(r.Context(), tx, uid, b.GroupIDs)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	var exists bool
	if e = tx.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1)", symbol).Scan(&exists); e != nil {
		s.dbError(w, e)
		return
	}
	if !exists {
		fail(w, 404, "找不到股票")
		return
	}
	if r.Method == "DELETE" {
		_, e = tx.Exec(r.Context(), "DELETE FROM watchlist_group_members WHERE user_id=$1 AND symbol=$2 AND group_id=ANY($3)", uid, symbol, ids)
	} else {
		_, e = tx.Exec(r.Context(), "INSERT INTO watchlist_group_members(user_id,group_id,symbol) SELECT $1,unnest($2::bigint[]),$3 ON CONFLICT DO NOTHING", uid, ids, symbol)
	}
	if e == nil {
		e = tx.Commit(r.Context())
	}
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
