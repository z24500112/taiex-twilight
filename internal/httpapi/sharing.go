package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/research"
)

// Sharing. A member's 選股範本 (screeners), 策略 (strategies) and Pine 腳本
// (pine_scripts) are their own until they switch sharing on. Every active
// member then sees the shared item with the sharer's username, can look at
// it, and can copy it into their own; the copy is theirs from then on. Nobody
// but the owner edits, deletes, shares or runs the original, and switching
// sharing off, or deleting, hides it again without touching the copies.

// sharedKind is one kind of item that can be shared.
type sharedKind struct {
	table    string
	notFound string
	// live narrows the owner's own rows to those still in their lists.
	live string
}

var (
	sharedScreeners  = sharedKind{table: "screeners", notFound: "找不到選股範本"}
	sharedStrategies = sharedKind{table: "strategies", notFound: "找不到策略", live: " AND t.deleted_at IS NULL"}
	sharedPine       = sharedKind{table: "pine_scripts", notFound: "找不到腳本"}
)

// sharedBy joins the owner of a shared item that another active member sees.
const sharedBy = ` JOIN users u ON u.id=t.user_id
	WHERE t.shared_at IS NOT NULL AND t.user_id<>$1 AND u.status='active'`

func pathID(r *http.Request) int64 {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id
}

// shareItem switches sharing of the member's own item on or off:
// PUT /{kind}/{id}/sharing {shared}. Sharing again keeps the first time.
func (s *Server) shareItem(kind sharedKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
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
		var at *time.Time
		err := s.S.DB.QueryRow(r.Context(), `UPDATE `+kind.table+` t SET shared_at=CASE WHEN $3 THEN COALESCE(t.shared_at,now()) END
			WHERE t.id=$1 AND t.user_id=$2`+kind.live+` RETURNING t.shared_at`,
			pathID(r), user(r).ID, *b.Shared).Scan(&at)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, kind.notFound)
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 200, map[string]any{"shared": at != nil, "shared_at": at})
	}
}

// sharedItems lists what other members share: GET /shared/{kind}. Templates
// and strategies come with their content, without the sharer's own
// watchlist groups; scripts without their source (GET one to read it).
func (s *Server) sharedItems(kind sharedKind) http.HandlerFunc {
	fields := map[string]string{
		"screeners": `'definition',t.definition-'watch_group_ids'-'pine',
			'watch_groups',jsonb_typeof(t.definition->'watch_group_ids')='array'`,
		"strategies": `'draft',t.draft-'watch_group_ids'-'watched_on',
			'watch_groups',jsonb_typeof(t.draft->'watch_group_ids')='array'`,
		"pine_scripts": `'import_path',t.import_path`,
	}[kind.table]
	return func(w http.ResponseWriter, r *http.Request) {
		items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',t.id,'name',t.name,'owner',u.username,
			'shared_at',t.shared_at,'updated_at',t.updated_at,`+fields+`)
			FROM `+kind.table+` t`+sharedBy+kind.live+` ORDER BY t.shared_at DESC,t.id DESC LIMIT 500`, user(r).ID)
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 200, map[string]any{"items": items})
	}
}

// sharedPineScript reads a script another member shares:
// GET /shared/pine-scripts/{id}.
func (s *Server) sharedPineScript(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',t.id,'name',t.name,'owner',u.username,
		'shared_at',t.shared_at,'updated_at',t.updated_at,'import_path',t.import_path,'source',t.source)
		FROM pine_scripts t`+sharedBy+` AND t.id=$2`, user(r).ID, pathID(r))
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(items) == 0 {
		fail(w, 404, sharedPine.notFound)
		return
	}
	write(w, 200, items[0])
}

// copyShared copies an item another member shares into the member's own:
// POST /shared/{kind}/{id}/copy. A copy leaves out the sharer's watchlist
// groups, so a 僅自選股 pool becomes the member's whole watchlist, and a
// template's Pine script, which is the sharer's.
func (s *Server) copyShared(kind sharedKind) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, uid := r.Context(), user(r).ID
		var name, content, importPath string
		columns := map[string]string{"screeners": "t.definition::text,''", "strategies": "t.draft::text,''", "pine_scripts": "t.source,t.import_path"}[kind.table]
		err := s.S.DB.QueryRow(ctx, `SELECT t.name,`+columns+` FROM `+kind.table+` t`+sharedBy+kind.live+` AND t.id=$2`,
			uid, pathID(r)).Scan(&name, &content, &importPath)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, kind.notFound)
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		var id int64
		switch kind.table {
		case "screeners":
			var d research.ScreenDefinition
			if err = json.Unmarshal([]byte(content), &d); err == nil {
				d.WatchGroupIDs, d.Pine = nil, nil
				raw, _ := json.Marshal(d)
				err = s.S.DB.QueryRow(ctx, `INSERT INTO screeners(user_id,name,definition) VALUES($1,$2,$3) RETURNING id`, uid, name, raw).Scan(&id)
			}
		case "strategies":
			var d research.Definition
			if err = json.Unmarshal([]byte(content), &d); err == nil {
				d.WatchGroupIDs, d.WatchedOn = nil, ""
				raw, _ := json.Marshal(d)
				err = s.S.DB.QueryRow(ctx, `INSERT INTO strategies(user_id,name,draft) VALUES($1,$2,$3) RETURNING id`, uid, name, raw).Scan(&id)
			}
		default:
			err = s.S.DB.QueryRow(ctx, `INSERT INTO pine_scripts(user_id,name,source,import_path) VALUES($1,$2,$3,$4) RETURNING id`,
				uid, name, content, importPath).Scan(&id)
			if err != nil {
				s.pineError(w, err)
				return
			}
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		write(w, 201, map[string]any{"id": id, "name": name})
	}
}

// deleteScreener deletes the member's own template. Screening runs keep
// their own copy of the definition, so they are unaffected.
func (s *Server) deleteScreener(w http.ResponseWriter, r *http.Request) {
	result, err := s.S.DB.Exec(r.Context(), `DELETE FROM screeners WHERE id=$1 AND user_id=$2`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if result.RowsAffected() == 0 {
		fail(w, 404, sharedScreeners.notFound)
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}

// deleteStrategy takes the member's own strategy out of their lists and out
// of sharing. Its published versions stay, so the backtests run on them still
// open, marked as of a deleted strategy; no new version or backtest starts.
func (s *Server) deleteStrategy(w http.ResponseWriter, r *http.Request) {
	result, err := s.S.DB.Exec(r.Context(), `UPDATE strategies SET deleted_at=now(),shared_at=NULL
		WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`, pathID(r), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if result.RowsAffected() == 0 {
		fail(w, 404, sharedStrategies.notFound)
		return
	}
	write(w, 200, map[string]bool{"ok": true})
}
