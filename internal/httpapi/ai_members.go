package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/aiauth"
	"twstock/internal/security"
)

// The pages of AI 連線: a member's own (which AI is connected, what each did)
// and 「AI 管理」, an administrator's over every member (user, 2026-12-28). A
// key is shown once, when it is made; what is said to an AI never comes here.

const aiConnectionJSON = `jsonb_build_object('id',c.id,'kind',c.kind,'software',c.software,'name',c.name,'scopes',c.scopes,'compact',c.compact,'created_at',c.created_at,
	'last_used_at',c.last_used_at,'expires_at',c.expires_at,'revoked_at',c.revoked_at,'revoke_reason',c.revoke_reason,'state',` + aiState + `,
	'calls',(SELECT count(*) FROM ai_calls k WHERE k.connection_id=c.id),'failed',(SELECT count(*) FROM ai_calls k WHERE k.connection_id=c.id AND NOT k.ok),
	'last_error',COALESCE((SELECT k.error FROM ai_calls k WHERE k.connection_id=c.id AND NOT k.ok ORDER BY k.id DESC LIMIT 1),''))`

const aiKeysMax = 20

// aiSummary is for the menu: whether the member has the page, and how many AI
// are connected.
func (s *Server) aiSummary(w http.ResponseWriter, r *http.Request) {
	may, err := s.aiMayConnect(r.Context(), user(r))
	if err != nil {
		s.dbError(w, err)
		return
	}
	var connected, waiting int
	if may {
		err = s.S.DB.QueryRow(r.Context(), `SELECT count(*) FILTER (WHERE `+aiState+` IN `+aiLive+`),CASE WHEN $2 THEN (SELECT count(*) FROM ai_sites WHERE state='pending') ELSE 0 END
			FROM ai_connections c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1`, user(r).ID, user(r).admin()).Scan(&connected, &waiting)
		if err != nil {
			s.dbError(w, err)
			return
		}
	}
	write(w, 200, map[string]any{"open": may, "connected": connected, "sites_waiting": waiting})
}

func (s *Server) aiConnections(w http.ResponseWriter, r *http.Request) {
	items, err := s.S.JSON(r.Context(), `SELECT `+aiConnectionJSON+` FROM ai_connections c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1
		ORDER BY (`+aiState+` IN `+aiLive+`) DESC,COALESCE(c.last_used_at,c.created_at) DESC,c.id DESC LIMIT 200`, user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "url": s.canonicalOrigin(r) + aiPath, "here": s.origin(r) + aiPath, "names": aiauth.Names, "plugin": s.aiPluginAbout(r)})
}

// aiScopesProblem says what is wrong with a set of permissions sent by the page.
func aiScopesProblem(scopes []string) string {
	for _, v := range scopes {
		if !slices.Contains(aiauth.Scopes, v) {
			return "不支援的權限"
		}
	}
	return ""
}

func aiName(raw string) (string, string) {
	name := strings.TrimSpace(raw)
	if n := len([]rune(name)); n < 1 || n > 50 {
		return "", "名稱需為 1～50 字"
	}
	return name, ""
}

// aiConnectionSave renames a connection or changes what it may do, from the
// next call on.
func (s *Server) aiConnectionSave(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Name    string   `json:"name"`
		Scopes  []string `json:"scopes"`
		Compact bool     `json:"compact"`
	}
	if !decode(w, r, &b) {
		return
	}
	name, problem := aiName(b.Name)
	if problem == "" {
		problem = aiScopesProblem(b.Scopes)
	}
	if problem != "" {
		fail(w, 400, problem)
		return
	}
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE ai_connections SET name=$3,scopes=$4,compact=$5 WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`,
		notifyID(r), user(r).ID, name, aiauth.Granted(b.Scopes, user(r).admin()), b.Compact)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 404, "找不到這個連線，可能已經中斷")
		return
	}
	write(w, 200, map[string]any{"ok": true})
}

// aiDisconnect ends one of the member's connections.
func (s *Server) aiDisconnect(w http.ResponseWriter, r *http.Request) {
	s.aiEnd(w, r, user(r).ID, "會員自行中斷")
}

// aiAdminDisconnect ends anybody's.
func (s *Server) aiAdminDisconnect(w http.ResponseWriter, r *http.Request) {
	s.aiEnd(w, r, 0, "由管理員中斷")
}

func (s *Server) aiEnd(w http.ResponseWriter, r *http.Request, member int64, reason string) {
	found := false
	err := pgx.BeginFunc(r.Context(), s.S.DB, func(tx pgx.Tx) error {
		var id, owner int64
		var name string
		err := tx.QueryRow(r.Context(), `SELECT id,user_id,name FROM ai_connections WHERE id=$1 AND ($2=0 OR user_id=$2) AND revoked_at IS NULL FOR UPDATE`, notifyID(r), member).Scan(&id, &owner, &name)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		by := user(r).ID
		if err = aiRevoke(r.Context(), tx, id, &by, reason); err != nil {
			return err
		}
		_, err = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$2,'ai_disconnect',$3)`, by, owner, name)
		return err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	if !found {
		fail(w, 404, "找不到這個連線，可能已經中斷")
		return
	}
	write(w, 200, map[string]any{"ok": true})
}

// aiKeyMake makes a key for software that cannot sign in, a model on the
// member's own computer for one. The answer is the only time it is seen.
func (s *Server) aiKeyMake(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Name     string   `json:"name"`
		Software string   `json:"software"`
		Scopes   []string `json:"scopes"`
		Compact  bool     `json:"compact"`
		Days     int      `json:"days"`
	}
	if !decode(w, r, &b) {
		return
	}
	name, problem := aiName(b.Name)
	switch {
	case problem != "":
	case aiauth.Names[b.Software] == "":
		problem = "請選擇 AI 軟體"
	case b.Days != 30 && b.Days != 90 && b.Days != 365:
		problem = "期限請選擇 30、90 或 365 天"
	default:
		problem = aiScopesProblem(b.Scopes)
	}
	if problem != "" {
		fail(w, 400, problem)
		return
	}
	key := "mpk_" + security.Random(32)
	expires := time.Now().Add(time.Duration(b.Days) * 24 * time.Hour)
	var id int64
	many := false
	err := pgx.BeginFunc(r.Context(), s.S.DB, func(tx pgx.Tx) error {
		// One at a time: the member's row is held while the keys are counted.
		if _, err := tx.Exec(r.Context(), `SELECT 1 FROM users WHERE id=$1 FOR UPDATE`, user(r).ID); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(r.Context(), `SELECT count(*) FROM ai_connections WHERE user_id=$1 AND kind='key' AND revoked_at IS NULL AND expires_at>now()`, user(r).ID).Scan(&n); err != nil {
			return err
		}
		if many = n >= aiKeysMax; many {
			return nil
		}
		if err := tx.QueryRow(r.Context(), `INSERT INTO ai_connections(user_id,kind,software,name,scopes,compact,auth_version,expires_at) VALUES($1,'key',$2,$3,$4,$5,$6,$7) RETURNING id`,
			user(r).ID, b.Software, name, aiauth.Granted(b.Scopes, user(r).admin()), b.Compact, user(r).AuthVersion, expires).Scan(&id); err != nil {
			return err
		}
		if _, err := tx.Exec(r.Context(), `INSERT INTO ai_tokens(hash,connection_id,kind,expires_at) VALUES($1,$2,'key',$3)`, security.Hash(key), id, expires); err != nil {
			return err
		}
		if err := aiNotice(r.Context(), tx, id, aiConnected, "", 0); err != nil {
			return err
		}
		_, err := tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'ai_key',$2)`, user(r).ID, name)
		return err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	if many {
		fail(w, 409, fmt.Sprintf("最多同時保留 %d 組有效的連線金鑰，請先中斷不用的", aiKeysMax))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	write(w, 201, map[string]any{"id": id, "key": key, "expires_at": expires})
}

const aiCallJSON = `jsonb_build_object('id',k.id,'at',k.at,'tool',k.tool,'scope',k.scope,'detail',k.detail,'ok',k.ok,'error',k.error,'took_ms',k.took_ms,'connection_id',k.connection_id,'name',c.name,'software',c.software)`

// aiPage lists calls by the filters of a page, the newest first.
func (s *Server) aiPage(w http.ResponseWriter, r *http.Request, member int64, admin bool) {
	q := r.URL.Query()
	page, size := boundedInt(q.Get("page"), 1, 1, 100000), boundedInt(q.Get("page_size"), 30, 1, 100)
	for _, name := range []string{"from", "to"} {
		if v := q.Get(name); v != "" {
			if _, err := time.Parse(time.DateOnly, v); err != nil {
				fail(w, 400, "日期格式不正確")
				return
			}
		}
	}
	connection, _ := strconv.ParseInt(q.Get("connection"), 10, 64)
	args := []any{member, connection, q.Get("scope"), q.Get("result"), q.Get("from"), q.Get("to"), strings.TrimSpace(q.Get("q")), q.Get("software")}
	where := ` FROM ai_calls k JOIN ai_connections c ON c.id=k.connection_id JOIN users u ON u.id=k.user_id WHERE ($1=0 OR k.user_id=$1) AND ($2=0 OR k.connection_id=$2) AND ($3='' OR k.scope=$3)
		AND ($4='' OR k.ok=($4='ok')) AND ($5='' OR k.at>=($5||' 00:00+08')::timestamptz) AND ($6='' OR k.at<($6||' 00:00+08')::timestamptz+interval '1 day')
		AND ($7='' OR k.detail ILIKE '%'||$7||'%' OR k.tool ILIKE '%'||$7||'%' OR k.error ILIKE '%'||$7||'%') AND ($8='' OR c.software=$8)`
	var total int
	if err := s.S.DB.QueryRow(r.Context(), `SELECT count(*)`+where, args...).Scan(&total); err != nil {
		s.dbError(w, err)
		return
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	row := aiCallJSON
	if admin {
		row += `||jsonb_build_object('user_id',u.id,'member',u.display_name,'username',u.username)`
	}
	items, err := s.S.JSON(r.Context(), `SELECT `+row+where+` ORDER BY k.id DESC LIMIT $9 OFFSET $10`, append(args, size, (page-1)*size)...)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "total": total, "page": page, "total_pages": pages, "days": 30})
}

func (s *Server) aiCalls(w http.ResponseWriter, r *http.Request) {
	s.aiPage(w, r, user(r).ID, false)
}

func (s *Server) aiAdminCalls(w http.ResponseWriter, r *http.Request) {
	member, _ := strconv.ParseInt(r.URL.Query().Get("user"), 10, 64)
	s.aiPage(w, r, member, true)
}

// aiAdminConnections lists every member with the AI they connected, those
// without any too.
func (s *Server) aiAdminConnections(w http.ResponseWriter, r *http.Request) {
	ctx, query := r.Context(), r.URL.Query()
	q, software, show := strings.TrimSpace(query.Get("q")), query.Get("software"), query.Get("show")
	page, size := boundedInt(query.Get("page"), 1, 1, 100000), boundedInt(query.Get("page_size"), 50, 1, 100)
	totals, err := s.S.JSON(ctx, `SELECT jsonb_build_object('members',count(DISTINCT c.user_id) FILTER (WHERE x.live),'connections',count(*) FILTER (WHERE x.live),'broken',count(*) FILTER (WHERE x.state IN ('changed','expired')),
		'software',COALESCE((SELECT jsonb_object_agg(software,n) FROM (SELECT c.software,count(*) n FROM ai_connections c JOIN users u ON u.id=c.user_id WHERE `+aiState+` IN `+aiLive+` GROUP BY 1) y),'{}'))
		FROM ai_connections c JOIN users u ON u.id=c.user_id CROSS JOIN LATERAL (SELECT `+aiState+` state,`+aiState+` IN `+aiLive+` live) x`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	has := func(extra string) string {
		return `EXISTS(SELECT 1 FROM ai_connections c WHERE c.user_id=u.id AND c.revoked_at IS NULL` + extra + `)`
	}
	members := ` FROM users u WHERE ($1='' OR u.username ILIKE '%'||$1||'%' OR u.display_name ILIKE '%'||$1||'%') AND ($2='' OR ` + has(` AND c.software=$2`) + `)
		AND ($3<>'problem' OR ` + has(` AND `+aiState+` NOT IN `+aiLive) + `) AND ($3<>'connected' OR ` + has(` AND `+aiState+` IN `+aiLive) + `) AND ($3<>'none' OR NOT ` + has(` AND `+aiState+` IN `+aiLive) + `)`
	var total int
	if err := s.S.DB.QueryRow(ctx, `SELECT count(*)`+members, q, software, show).Scan(&total); err != nil {
		s.dbError(w, err)
		return
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',u.id,'username',u.username,'display_name',u.display_name,'role',u.role,'status',u.status,'connections',COALESCE((
		SELECT jsonb_agg(`+aiConnectionJSON+` ORDER BY c.revoked_at IS NOT NULL,COALESCE(c.last_used_at,c.created_at) DESC,c.id DESC) FROM ai_connections c WHERE c.user_id=u.id),'[]'))`+members+`
		ORDER BY u.id LIMIT $4 OFFSET $5`, q, software, show, size, (page-1)*size)
	if err != nil {
		s.dbError(w, err)
		return
	}
	names, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',id,'display_name',display_name,'username',username) FROM users ORDER BY id LIMIT 1000`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"totals": totals[0], "items": items, "total": total, "page": page, "total_pages": pages, "names": aiauth.Names, "members": names})
}

// aiAdminSettings: who it is open to, and the sites asking to be let in.
func (s *Server) aiAdminSettings(w http.ResponseWriter, r *http.Request) {
	var open bool
	var at *time.Time
	if err := s.S.DB.QueryRow(r.Context(), `SELECT `+aiOpen+`,(SELECT updated_at FROM settings WHERE key='ai-open')`).Scan(&open, &at); err != nil {
		s.dbError(w, err)
		return
	}
	sites, err := s.S.JSON(r.Context(), `SELECT to_jsonb(x)-'decided_by'||jsonb_build_object('decided_by',(SELECT display_name FROM users WHERE id=x.decided_by)) FROM ai_sites x ORDER BY state<>'pending',last_at DESC LIMIT 200`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	built := []map[string]string{}
	for host, software := range aiauth.Sites {
		built = append(built, map[string]string{"host": host, "name": aiauth.Names[software]})
	}
	slices.SortFunc(built, func(a, b map[string]string) int { return strings.Compare(a["host"], b["host"]) })
	write(w, 200, map[string]any{"open": open, "updated_at": at, "sites": sites, "built_in": built})
}

func (s *Server) aiAdminOpen(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Open *bool `json:"open"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.Open == nil {
		fail(w, 400, "請選擇開放對象")
		return
	}
	value, text := "admins", "AI 連線改為只有管理員可用"
	if *b.Open {
		value, text = "all", "AI 連線開放給全部會員"
	}
	err := pgx.BeginFunc(r.Context(), s.S.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(r.Context(), `INSERT INTO settings(key,value,updated_at) VALUES($1,jsonb_build_object('open',$2::text),now()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`, aiOpenSetting, value); err != nil {
			return err
		}
		_, err := tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'ai_open',$2)`, user(r).ID, text)
		return err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.aiAdminSettings(w, r)
}

// aiAdminSite lets a site in, or keeps it out. One of the built-in list can be
// kept out as well; the connections it already has end with it.
func (s *Server) aiAdminSite(w http.ResponseWriter, r *http.Request) {
	var b struct {
		State string `json:"state"`
	}
	if !decode(w, r, &b) {
		return
	}
	host := strings.ToLower(r.PathValue("host"))
	if b.State != "allowed" && b.State != "blocked" {
		fail(w, 400, "請選擇核准或拒絕")
		return
	}
	found := true
	err := pgx.BeginFunc(r.Context(), s.S.DB, func(tx pgx.Tx) error {
		tag, err := tx.Exec(r.Context(), `UPDATE ai_sites SET state=$2,decided_by=$3,decided_at=now() WHERE host=$1`, host, b.State, user(r).ID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			if found = aiauth.Sites[host] != ""; !found {
				return nil
			}
			if _, err = tx.Exec(r.Context(), `INSERT INTO ai_sites(host,state,name,attempts,decided_by,decided_at) VALUES($1,$2,$3,0,$4,now())`, host, b.State, aiauth.Names[aiauth.Sites[host]], user(r).ID); err != nil {
				return err
			}
		}
		if b.State == "blocked" {
			if err = s.aiEndSite(r.Context(), tx, host, user(r).ID); err != nil {
				return err
			}
		}
		_, err = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'ai_site',$2)`, user(r).ID, map[string]string{"allowed": "核准 AI 網站 ", "blocked": "拒絕 AI 網站 "}[b.State]+host)
		return err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	if !found {
		fail(w, 404, "找不到這個網站")
		return
	}
	s.aiAdminSettings(w, r)
}

func (s *Server) aiEndSite(ctx context.Context, tx pgx.Tx, host string, by int64) error {
	rows, err := tx.Query(ctx, `SELECT c.id,k.redirect_uris FROM ai_connections c JOIN ai_clients k ON k.id=c.client_id WHERE c.revoked_at IS NULL`)
	if err != nil {
		return err
	}
	ids := []int64{}
	var id int64
	var redirects []string
	if _, err = pgx.ForEachRow(rows, []any{&id, &redirects}, func() error {
		if slices.ContainsFunc(redirects, func(raw string) bool { return aiauth.Host(raw) == host }) {
			ids = append(ids, id)
		}
		return nil
	}); err != nil {
		return err
	}
	for _, id := range ids {
		if err = aiRevoke(ctx, tx, id, &by, "管理員停用了 "+host); err != nil {
			return err
		}
	}
	return nil
}
