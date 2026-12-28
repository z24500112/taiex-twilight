package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/oauthex"

	"twstock/internal/aiauth"
	"twstock/internal/security"
)

// AI 連線 (user, 2026-12-28), how an AI assistant is let in: the site is its
// own OAuth 2.1 authorization server. The software sends the member here, who
// signs in as always and agrees on /oauth/authorize; the software then fetches
// its tokens at /oauth/token. Software that cannot do that carries a key its
// member made on the page. docs/ai-connection.md.

const (
	aiCodeLife    = 5 * time.Minute
	aiAccessLife  = time.Hour
	aiRefreshLife = 60 * 24 * time.Hour
	// aiRefreshGrace: an answer lost on the way is asked for again.
	aiRefreshGrace = time.Minute
	aiOpenSetting  = "ai-open"
	aiPath         = "/mcp"
	// aiSitesWaiting is how many unknown sites wait for an administrator.
	aiSitesWaiting = 50
)

// aiOffered are the permissions software can ask for. An administrator's own
// is ticked on the page, never asked for.
var aiOffered = []string{aiauth.ScopeRead, aiauth.ScopeRun, aiauth.ScopeManage}

// aiOpen is whether every member may connect an AI, not administrators alone.
const aiOpen = `COALESCE((SELECT value->>'open' FROM settings WHERE key='ai-open'),'admins')='all'`

// aiState is how a connection c of member u is doing.
const aiState = `CASE WHEN c.revoked_at IS NOT NULL THEN 'revoked' WHEN u.status<>'active' OR NOT (u.role='admin' OR ` + aiOpen + `) THEN 'closed'
	WHEN c.auth_version<>u.auth_version THEN 'changed'
	WHEN c.kind='key' AND c.expires_at<=now() OR c.kind='login' AND NOT EXISTS(SELECT 1 FROM ai_tokens t WHERE t.connection_id=c.id AND t.kind='refresh' AND t.replaced_at IS NULL AND t.expires_at>now()) THEN 'expired'
	WHEN c.kind='key' AND c.expires_at<=now()+interval '7 days' THEN 'expiring'
	WHEN c.last_used_at IS NULL THEN 'waiting' WHEN c.last_used_at<now()-interval '30 days' THEN 'idle' ELSE 'ok' END`

// aiLive are the states of one that works.
const aiLive = `('expiring','waiting','idle','ok')`

func aiJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Cache-Control", "no-store")
	write(w, status, v)
}

// aiFail answers software in the words of OAuth.
func aiFail(w http.ResponseWriter, status int, code, message string) {
	aiJSON(w, status, map[string]any{"error": code, "error_description": message})
}

// aiMetadata tells software where to sign in: the server of /mcp (RFC 9728)
// and the site as its own authorization server (RFC 8414).
// aiNotes counts what is written down in a minute.
type aiNotes struct {
	mu     sync.Mutex
	minute time.Time
	count  int
}

type aiStatus struct {
	http.ResponseWriter
	code int
}

func (w *aiStatus) WriteHeader(code int) {
	w.code = code
	w.ResponseWriter.WriteHeader(code)
}

// aiNoted writes down what software asks for ahead of its connection, and what it got:
// where one gives up nobody else can tell. The query, which may hold a code, is left out;
// what a connection calls is in ai_calls.
func (s *Server) aiNoted(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a := r.Header.Get("Authorization"); a != "" && !strings.HasPrefix(a, "Basic ") {
			h.ServeHTTP(w, r)
			return
		}
		status := &aiStatus{ResponseWriter: w, code: http.StatusOK}
		h.ServeHTTP(status, r)
		s.aiNotes.mu.Lock()
		defer s.aiNotes.mu.Unlock()
		if now := time.Now().Truncate(time.Minute); !now.Equal(s.aiNotes.minute) {
			s.aiNotes.minute, s.aiNotes.count = now, 0
		}
		if s.aiNotes.count++; s.aiNotes.count <= 60 {
			log.Printf("ai: %s %.120q %d %.80q", r.Method, r.URL.Path, status.code, r.UserAgent())
		}
	})
}

func (s *Server) aiResourceMetadata(w http.ResponseWriter, r *http.Request) {
	origin := s.origin(r)
	auth.ProtectedResourceMetadataHandler(&oauthex.ProtectedResourceMetadata{Resource: origin + aiPath, AuthorizationServers: []string{origin},
		ScopesSupported: aiOffered, BearerMethodsSupported: []string{"header"}, ResourceName: "暮盤"}).ServeHTTP(w, r)
}

func (s *Server) aiServerMetadata(w http.ResponseWriter, r *http.Request) {
	origin := s.origin(r)
	w.Header().Set("Access-Control-Allow-Origin", "*")
	write(w, 200, map[string]any{"issuer": origin, "authorization_endpoint": origin + "/oauth/authorize", "token_endpoint": origin + "/oauth/token",
		"registration_endpoint": origin + "/oauth/register", "revocation_endpoint": origin + "/oauth/revoke",
		"response_types_supported": []string{"code"}, "response_modes_supported": []string{"query"}, "grant_types_supported": []string{"authorization_code", "refresh_token"},
		"code_challenge_methods_supported": []string{"S256"}, "token_endpoint_auth_methods_supported": []string{"none"}, "revocation_endpoint_auth_methods_supported": []string{"none"},
		"scopes_supported": aiOffered, "client_id_metadata_document_supported": true, "authorization_response_iss_parameter_supported": true})
}

// aiSiteAllowed is whether software of a site may be let in: the ones the
// guide names, and those an administrator allowed. An address on Google's relay
// has to be Gemini's as well (aiCheckSites).
func (s *Server) aiSiteAllowed(ctx context.Context, host string) (bool, error) {
	var state string
	err := s.S.DB.QueryRow(ctx, `SELECT state FROM ai_sites WHERE host=$1`, host).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		return aiauth.Sites[host] != "", nil
	}
	return state == "allowed", err
}

// aiAskSite puts an unknown site before the administrators.
func (s *Server) aiAskSite(ctx context.Context, host, name string) error {
	if len(host) > 253 {
		return nil
	}
	_, err := s.S.DB.Exec(ctx, `INSERT INTO ai_sites(host,name) SELECT $1::text,$2::text WHERE EXISTS(SELECT 1 FROM ai_sites WHERE host=$1) OR (SELECT count(*) FROM ai_sites WHERE state='pending')<$3
		ON CONFLICT(host) DO UPDATE SET attempts=ai_sites.attempts+1,last_at=now(),name=excluded.name`, host, name, aiSitesWaiting)
	return err
}

type aiRefused struct{ message string }

func (e aiRefused) Error() string { return e.message }

// aiCheckSites refuses software that would take the member, or their code,
// to a site nobody let in.
func (s *Server) aiCheckSites(ctx context.Context, c aiauth.Client) error {
	hosts := []string{}
	if c.Document {
		hosts = append(hosts, aiauth.Host(c.ID))
	}
	for _, raw := range c.RedirectURIs {
		if aiauth.Loopback(raw) {
			continue
		}
		host := aiauth.Host(raw)
		if aiauth.Sites[host] != "" && aiauth.Site(raw) == "" {
			// Somebody else's account linking: no word of an administrator lets it in.
			log.Printf("ai: %q of %.80q is not an address of %s", raw, c.Name, aiauth.Names[aiauth.Sites[host]])
			return aiRefused{"「" + host + "」的這個回傳網址不是 " + aiauth.Names[aiauth.Sites[host]] + " 的，為了安全不能連線"}
		}
		hosts = append(hosts, host)
	}
	for _, host := range hosts {
		ok, err := s.aiSiteAllowed(ctx, host)
		if err != nil {
			return err
		}
		if !ok {
			if err := s.aiAskSite(ctx, host, c.Name); err != nil {
				return err
			}
			return aiRefused{"「" + host + "」還沒有核准，已通知管理員。核准後請再連線一次"}
		}
	}
	return nil
}

// aiClient finds the software of a client id. A description is read again
// after a day; while it cannot be, what it said last holds for a month.
func (s *Server) aiClient(ctx context.Context, id string) (aiauth.Client, error) {
	c := aiauth.Client{ID: id}
	var age time.Duration
	var seconds float64
	err := s.S.DB.QueryRow(ctx, `SELECT name,redirect_uris,document,extract(epoch FROM now()-fetched_at)::float8 FROM ai_clients WHERE id=$1`, id).Scan(&c.Name, &c.RedirectURIs, &c.Document, &seconds)
	known := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return c, err
	}
	age = time.Duration(seconds * float64(time.Second))
	if !aiauth.DocumentID(id) {
		if !known {
			return c, aiRefused{"這個 AI 軟體沒有登記過，請在 AI 軟體裡移除這個連線後重新加入"}
		}
		return c, s.aiCheckSites(ctx, c)
	}
	if known && age < 24*time.Hour {
		return c, s.aiCheckSites(ctx, c)
	}
	// Its own site first: nothing is read from one nobody let in.
	if err := s.aiCheckSites(ctx, aiauth.Client{ID: id, Name: aiauth.Host(id), Document: true}); err != nil {
		return c, err
	}
	fresh, err := s.aiDocuments().Read(ctx, id)
	if err != nil {
		if known && age < 30*24*time.Hour {
			return c, s.aiCheckSites(ctx, c)
		}
		return c, aiRefused{err.Error()}
	}
	if err := s.aiCheckSites(ctx, fresh); err != nil {
		return fresh, err
	}
	return fresh, s.aiSaveClient(ctx, fresh)
}

func (s *Server) aiSaveClient(ctx context.Context, c aiauth.Client) error {
	_, err := s.S.DB.Exec(ctx, `INSERT INTO ai_clients(id,name,redirect_uris,document) VALUES($1,$2,$3,$4)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name,redirect_uris=excluded.redirect_uris,fetched_at=now()`, c.ID, c.Name, c.RedirectURIs, c.Document)
	return err
}

func (s *Server) aiDocuments() *aiauth.Documents {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.AIDocuments == nil {
		s.AIDocuments = aiauth.NewDocuments()
	}
	return s.AIDocuments
}

// aiRegister is how software without a public description introduces itself
// (RFC 7591).
func (s *Server) aiRegister(w http.ResponseWriter, r *http.Request) {
	if s.authIPLimit(r, "ai-register", 60) {
		aiFail(w, 429, "temporarily_unavailable", "登記次數過多，請稍後再試")
		return
	}
	var b struct {
		Name         string   `json:"client_name"`
		RedirectURIs []string `json:"redirect_uris"`
		Method       string   `json:"token_endpoint_auth_method"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&b); err != nil {
		aiFail(w, 400, "invalid_client_metadata", "登記內容格式不正確")
		return
	}
	c := aiauth.Client{ID: "ai_" + security.Random(18), Name: b.Name, RedirectURIs: b.RedirectURIs}
	if b.Method != "client_secret_post" && b.Method != "client_secret_basic" {
		b.Method = "none"
	}
	if err := c.Check(); err != nil {
		aiFail(w, 400, "invalid_redirect_uri", err.Error())
		return
	}
	err := s.aiCheckSites(r.Context(), c)
	if refused := (aiRefused{}); errors.As(err, &refused) {
		aiFail(w, 400, "invalid_redirect_uri", refused.message)
		return
	}
	answer := map[string]any{"client_id": c.ID, "client_id_issued_at": time.Now().Unix(), "client_name": c.Name, "redirect_uris": c.RedirectURIs,
		"token_endpoint_auth_method": b.Method, "grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"}}
	if err == nil {
		err = s.aiSaveClient(r.Context(), c)
	}
	if err == nil && b.Method != "none" {
		// The metadata offers public clients alone, whom PKCE serves; one that asks
		// for a secret all the same gets it and has to show it from then on.
		secret := "mps_" + security.Random(32)
		answer["client_secret"], answer["client_secret_expires_at"] = secret, 0
		_, err = s.S.DB.Exec(r.Context(), `UPDATE ai_clients SET secret_hash=$2 WHERE id=$1`, c.ID, security.Hash(secret))
	}
	if err != nil {
		log.Printf("ai register: %v", err)
		aiFail(w, 500, "server_error", "暫時無法登記，請稍後再試")
		return
	}
	log.Printf("ai: registered %.80q, %d addresses at %.80q, %s", c.Name, len(c.RedirectURIs), aiauth.Host(c.RedirectURIs[0]), b.Method)
	aiJSON(w, 201, answer)
}

// aiClientSecret checks the secret of software that has one, from the form or
// a Basic header (RFC 6749 2.3.1), and takes the client's id from the header
// where the form leaves it out.
func (s *Server) aiClientSecret(r *http.Request) (bool, error) {
	id, secret := r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	if name, password, ok := r.BasicAuth(); ok {
		name, err1 := url.QueryUnescape(name)
		password, err2 := url.QueryUnescape(password)
		if err1 != nil || err2 != nil || id != "" && id != name {
			return false, nil
		}
		id, secret = name, password
		r.PostForm.Set("client_id", id)
	}
	var known string
	// Without an id, the client of the code or token itself.
	err := s.S.DB.QueryRow(r.Context(), `SELECT COALESCE(max(secret_hash),'') FROM ai_clients WHERE id=$1
		OR $1='' AND id IN (SELECT client_id FROM ai_codes WHERE hash=$2 UNION SELECT c.client_id FROM ai_tokens t JOIN ai_connections c ON c.id=t.connection_id WHERE t.hash=$3)`,
		id, security.Hash(r.PostForm.Get("code")), security.Hash(r.PostForm.Get("refresh_token"))).Scan(&known)
	return known == "" || subtle.ConstantTimeCompare([]byte(known), []byte(security.Hash(secret))) == 1, err
}

// aiAsk is a request to be let in, as the software sent the member with it.
type aiAsk struct {
	client                     aiauth.Client
	redirect, state, challenge string
	issuer                     string
}

// back is where the member returns to, with the answer.
func (a aiAsk) back(values map[string]string) string {
	u, _ := url.Parse(a.redirect)
	q := u.Query()
	for k, v := range values {
		q.Set(k, v)
	}
	if a.state != "" {
		q.Set("state", a.state)
	}
	q.Set("iss", a.issuer)
	u.RawQuery = q.Encode()
	return u.String()
}

// aiReadAsk checks a request. What cannot be trusted to go back is an error;
// anything else wrong goes back to the software as refused.
func (s *Server) aiReadAsk(r *http.Request, q url.Values) (ask aiAsk, refused string, err error) {
	ask = aiAsk{redirect: q.Get("redirect_uri"), state: q.Get("state"), challenge: q.Get("code_challenge"), issuer: s.origin(r)}
	if q.Get("client_id") == "" {
		return ask, "", aiRefused{"這個網址缺少 AI 軟體的資料，請從 AI 軟體重新開始連線"}
	}
	if ask.client, err = s.aiClient(r.Context(), q.Get("client_id")); err != nil {
		return ask, "", err
	}
	if ask.redirect == "" && len(ask.client.RedirectURIs) == 1 {
		ask.redirect = ask.client.RedirectURIs[0]
	}
	if !aiauth.RedirectAllowed(ask.client.RedirectURIs, ask.redirect) {
		return ask, "", aiRefused{"回傳網址和這個 AI 軟體登記的不同，為了安全已停止連線"}
	}
	switch {
	case q.Get("response_type") != "code":
		refused = ask.back(map[string]string{"error": "unsupported_response_type", "error_description": "only code is supported"})
	case q.Get("code_challenge_method") != "S256" || !aiauth.ValidChallenge(ask.challenge):
		refused = ask.back(map[string]string{"error": "invalid_request", "error_description": "PKCE with S256 is required"})
	case q.Get("resource") != "" && !s.aiResource(q.Get("resource")) && !s.aiSameResource(q.Get("resource"), s.origin(r)):
		refused = ask.back(map[string]string{"error": "invalid_target", "error_description": "unknown resource"})
	}
	return ask, refused, nil
}

// aiResource is whether an address names this site's /mcp, at any of the
// addresses the site is known by.
func (s *Server) aiResource(raw string) bool {
	origins, err := s.originMap()
	if err != nil {
		return false
	}
	for _, origin := range origins {
		if s.aiSameResource(raw, origin) {
			return true
		}
	}
	return false
}

func (s *Server) aiSameResource(raw, origin string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Fragment != "" || u.RawQuery != "" || u.User != nil {
		return false
	}
	path := strings.TrimSuffix(u.Path, "/")
	return strings.ToLower(u.Scheme+"://"+u.Host) == origin && (path == aiPath || path == "")
}

// aiMayConnect: an administrator, and every member once it is opened.
func (s *Server) aiMayConnect(ctx context.Context, u identity) (bool, error) {
	if u.admin() {
		return true, nil
	}
	var open bool
	err := s.S.DB.QueryRow(ctx, `SELECT `+aiOpen).Scan(&open)
	return open, err
}

const aiNotOpen = "AI 連線目前只開放給管理員試用"

// aiOnly answers a member the feature is not open to.
func (s *Server) aiOnly(next http.HandlerFunc) http.HandlerFunc {
	return s.protect(func(w http.ResponseWriter, r *http.Request) {
		ok, err := s.aiMayConnect(r.Context(), user(r))
		if err != nil {
			s.dbError(w, err)
			return
		}
		if !ok {
			fail(w, 403, aiNotOpen)
			return
		}
		next(w, r)
	})
}

// aiAuthorizeAsk is what the page of the agreement shows.
func (s *Server) aiAuthorizeAsk(w http.ResponseWriter, r *http.Request) {
	ask, refused, err := s.aiReadAsk(r, r.URL.Query())
	if known := (aiRefused{}); errors.As(err, &known) {
		fail(w, 400, known.message)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if refused != "" {
		write(w, 200, map[string]any{"redirect": refused})
		return
	}
	software := ask.client.Software()
	before, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',c.id,'name',c.name,'created_at',c.created_at,'last_used_at',c.last_used_at)
		FROM ai_connections c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1 AND c.kind='login' AND c.software=$2 AND c.revoked_at IS NULL ORDER BY c.id DESC LIMIT 20`, user(r).ID, software)
	if err != nil {
		s.dbError(w, err)
		return
	}
	asked := strings.Fields(r.URL.Query().Get("scope"))
	write(w, 200, map[string]any{"client": map[string]any{"name": ask.client.Name, "software": software, "software_name": aiauth.Names[software], "host": aiauth.Host(ask.redirect),
		"local": aiauth.Loopback(ask.redirect)}, "asked": asked, "before": before})
}

// aiAuthorize takes the member's answer and says where to go back to.
func (s *Server) aiAuthorize(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Query    string   `json:"query"`
		Allow    bool     `json:"allow"`
		Scopes   []string `json:"scopes"`
		Compact  bool     `json:"compact"`
		Replaces []int64  `json:"replaces"`
	}
	if !decode(w, r, &b) {
		return
	}
	q, err := url.ParseQuery(strings.TrimPrefix(b.Query, "?"))
	if err != nil {
		fail(w, 400, "這個網址不完整，請從 AI 軟體重新開始連線")
		return
	}
	ask, refused, err := s.aiReadAsk(r, q)
	if known := (aiRefused{}); errors.As(err, &known) {
		fail(w, 400, known.message)
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if refused == "" && !b.Allow {
		refused = ask.back(map[string]string{"error": "access_denied", "error_description": "the member declined"})
	}
	if refused != "" {
		write(w, 200, map[string]any{"redirect": refused})
		return
	}
	software := ask.client.Software()
	name := aiauth.Names[software]
	if software == aiauth.Other {
		name = ask.client.Name
	}
	if b.Replaces == nil {
		b.Replaces = []int64{}
	}
	code := security.Random(32)
	if _, err = s.S.DB.Exec(r.Context(), `INSERT INTO ai_codes(hash,user_id,client_id,redirect_uri,challenge,software,name,scopes,compact,auth_version,replaces,expires_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, security.Hash(code), user(r).ID, ask.client.ID, ask.redirect, ask.challenge, software, name,
		aiauth.Granted(b.Scopes, user(r).admin()), b.Compact, user(r).AuthVersion, b.Replaces, time.Now().Add(aiCodeLife)); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"redirect": ask.back(map[string]string{"code": code})})
}

// aiToken gives software its tokens, for a member's code or an earlier token.
func (s *Server) aiToken(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseForm(); err != nil {
		aiFail(w, 400, "invalid_request", "請使用 application/x-www-form-urlencoded")
		return
	}
	if s.authIPLimit(r, "ai-token", 600) {
		aiFail(w, 429, "temporarily_unavailable", "次數過多，請稍後再試")
		return
	}
	s.aiTidy(r.Context())
	if v := r.PostForm.Get("resource"); v != "" && !s.aiResource(v) && !s.aiSameResource(v, s.origin(r)) {
		aiFail(w, 400, "invalid_target", "這不是本站的 AI 連線網址")
		return
	}
	ok, err := s.aiClientSecret(r)
	if err != nil {
		log.Printf("ai client: %v", err)
		aiFail(w, 500, "server_error", "暫時無法處理，請稍後再試")
		return
	}
	if !ok {
		w.Header().Set("WWW-Authenticate", `Basic realm="twstock"`)
		aiFail(w, 401, "invalid_client", "軟體的代號或密碼不正確，請重新連線")
		return
	}
	var out map[string]any
	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		out, err = s.aiTokenForCode(r.Context(), r.PostForm)
	case "refresh_token":
		out, err = s.aiTokenAgain(r.Context(), r.PostForm)
	default:
		aiFail(w, 400, "unsupported_grant_type", "不支援的授權方式")
		return
	}
	if known := (aiRefused{}); errors.As(err, &known) {
		aiFail(w, 400, "invalid_grant", known.message)
		return
	}
	if err != nil {
		log.Printf("ai token: %v", err)
		aiFail(w, 500, "server_error", "暫時無法處理，請稍後再試")
		return
	}
	aiJSON(w, 200, out)
}

func (s *Server) aiTokenForCode(ctx context.Context, form url.Values) (out map[string]any, err error) {
	var refused error
	err = pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		var uid, version int64
		var client, redirect, challenge, software, name string
		var scopes []string
		var compact, live, used bool
		var replaces []int64
		var connection *int64
		hash := security.Hash(form.Get("code"))
		err := tx.QueryRow(ctx, `SELECT user_id,client_id,redirect_uri,challenge,software,name,scopes,compact,auth_version,replaces,expires_at>now(),used_at IS NOT NULL,connection_id FROM ai_codes WHERE hash=$1 FOR UPDATE`, hash).
			Scan(&uid, &client, &redirect, &challenge, &software, &name, &scopes, &compact, &version, &replaces, &live, &used, &connection)
		if errors.Is(err, pgx.ErrNoRows) {
			refused = aiRefused{"授權碼無效，請重新連線"}
			return nil
		}
		if err != nil {
			return err
		}
		if used {
			// Somebody else has the code as well: what it opened is closed.
			refused = aiRefused{"授權碼已經用過，請重新連線"}
			if connection != nil {
				return aiRevoke(ctx, tx, *connection, nil, "授權碼被重複使用，為了安全已中斷")
			}
			return nil
		}
		if !live || form.Get("client_id") != client || form.Get("redirect_uri") != "" && form.Get("redirect_uri") != redirect || !aiauth.VerifierMatches(form.Get("code_verifier"), challenge) {
			refused = aiRefused{"授權碼已過期或資料不符，請重新連線"}
			return nil
		}
		var id int64
		err = tx.QueryRow(ctx, `INSERT INTO ai_connections(user_id,client_id,kind,software,name,scopes,compact,auth_version)
			SELECT u.id,$2,'login',$3,$4,$5,$6,$7 FROM users u WHERE u.id=$1 AND u.status='active' AND u.auth_version=$7 AND (u.role='admin' OR `+aiOpen+`) RETURNING id`,
			uid, client, software, name, scopes, compact, version).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			refused = aiRefused{"會員的狀態已變更，請重新連線"}
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE ai_codes SET used_at=now(),connection_id=$2 WHERE hash=$1`, hash, id); err != nil {
			return err
		}
		// The software may ask again with the id it was given (aiTidy).
		if _, err = tx.Exec(ctx, `UPDATE ai_clients SET fetched_at=now() WHERE id=$1 AND NOT document`, client); err != nil {
			return err
		}
		replaced, err := tx.Exec(ctx, `UPDATE ai_connections SET revoked_at=now(),revoked_by=user_id,revoke_reason='已由新的連線取代' WHERE user_id=$1 AND id=ANY($2) AND id<>$3 AND revoked_at IS NULL`, uid, replaces, id)
		if err != nil {
			return err
		}
		if err = aiNotice(ctx, tx, id, aiConnected, "", replaced.RowsAffected()); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'ai_connect',$2)`, uid, name); err != nil {
			return err
		}
		out, err = aiIssue(ctx, tx, id, scopes)
		return err
	})
	if err == nil {
		err = refused
	}
	return out, err
}

func (s *Server) aiTokenAgain(ctx context.Context, form url.Values) (out map[string]any, err error) {
	var refused error
	err = pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		var id int64
		var client *string
		var software string
		var scopes []string
		var live, late, works bool
		hash := security.Hash(form.Get("refresh_token"))
		err := tx.QueryRow(ctx, `SELECT c.id,c.client_id,c.software,c.scopes,t.expires_at>now(),COALESCE(t.replaced_at<now()-make_interval(secs=>$2),false),
			c.revoked_at IS NULL AND u.status='active' AND u.auth_version=c.auth_version AND (u.role='admin' OR `+aiOpen+`)
			FROM ai_tokens t JOIN ai_connections c ON c.id=t.connection_id JOIN users u ON u.id=c.user_id WHERE t.hash=$1 AND t.kind='refresh' FOR UPDATE OF t`, hash, aiRefreshGrace.Seconds()).
			Scan(&id, &client, &software, &scopes, &live, &late, &works)
		if errors.Is(err, pgx.ErrNoRows) {
			refused = aiRefused{"連線已失效，請重新連線"}
			return nil
		}
		if err != nil {
			return err
		}
		switch {
		case !works || !live || client == nil || form.Get("client_id") != "" && form.Get("client_id") != *client:
			refused = aiRefused{"連線已失效，請重新連線"}
			return nil
		case late:
			// An old token turning up again was copied: nobody keeps the connection.
			refused = aiRefused{"連線已失效，請重新連線"}
			return aiRevoke(ctx, tx, id, nil, "舊的更新金鑰被重複使用，為了安全已中斷")
		}
		if aiauth.KeepsRefresh(software) {
			// The same one, good for as long again.
			if _, err = tx.Exec(ctx, `UPDATE ai_tokens SET expires_at=$2 WHERE hash=$1`, hash, time.Now().Add(aiRefreshLife)); err != nil {
				return err
			}
			out, err = aiAccess(ctx, tx, id, scopes, form.Get("refresh_token"))
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE ai_tokens SET replaced_at=COALESCE(replaced_at,now()) WHERE hash=$1`, hash); err != nil {
			return err
		}
		out, err = aiIssue(ctx, tx, id, scopes)
		return err
	})
	if err == nil {
		err = refused
	}
	return out, err
}

// aiIssue writes a new pair of tokens for a connection.
func aiIssue(ctx context.Context, tx pgx.Tx, id int64, scopes []string) (map[string]any, error) {
	refresh := "mpr_" + security.Random(32)
	if _, err := tx.Exec(ctx, `INSERT INTO ai_tokens(hash,connection_id,kind,expires_at) VALUES($1,$2,'refresh',$3)`,
		security.Hash(refresh), id, time.Now().Add(aiRefreshLife)); err != nil {
		return nil, err
	}
	return aiAccess(ctx, tx, id, scopes, refresh)
}

// aiAccess writes a new access token, to go with a refresh token.
func aiAccess(ctx context.Context, tx pgx.Tx, id int64, scopes []string, refresh string) (map[string]any, error) {
	access := "mpa_" + security.Random(32)
	if _, err := tx.Exec(ctx, `INSERT INTO ai_tokens(hash,connection_id,kind,expires_at) VALUES($1,$2,'access',$3)`, security.Hash(access), id, time.Now().Add(aiAccessLife)); err != nil {
		return nil, err
	}
	return map[string]any{"access_token": access, "token_type": "Bearer", "expires_in": int(aiAccessLife.Seconds()), "refresh_token": refresh, "scope": strings.Join(scopes, " ")}, nil
}

// aiRevoke ends a connection and everything that opens it.
func aiRevoke(ctx context.Context, tx pgx.Tx, id int64, by *int64, reason string) error {
	ended, err := tx.Exec(ctx, `UPDATE ai_connections SET revoked_at=now(),revoked_by=$2,revoke_reason=$3 WHERE id=$1 AND revoked_at IS NULL`, id, by, reason)
	if err != nil {
		return err
	}
	if ended.RowsAffected() > 0 {
		if err = aiNotice(ctx, tx, id, aiRemoved, reason, 0); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `DELETE FROM ai_tokens WHERE connection_id=$1`, id)
	return err
}

// aiRevocation is the software giving its access back (RFC 7009): it is told
// so whatever it sent.
func (s *Server) aiRevocation(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseForm(); err != nil {
		aiFail(w, 400, "invalid_request", "請使用 application/x-www-form-urlencoded")
		return
	}
	err := pgx.BeginFunc(r.Context(), s.S.DB, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(r.Context(), `SELECT connection_id FROM ai_tokens WHERE hash=$1 AND kind<>'key'`, security.Hash(r.PostForm.Get("token"))).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		return aiRevoke(r.Context(), tx, id, nil, "由 AI 軟體中斷")
	})
	if err != nil {
		log.Printf("ai revoke: %v", err)
		aiFail(w, 500, "server_error", "暫時無法處理，請稍後再試")
		return
	}
	aiJSON(w, 200, map[string]any{})
}

// aiCaller is who a request to /mcp is: a connection, and its member as an
// ordinary one whatever their role, so that nothing an AI does reaches the
// site's administration.
type aiCaller struct {
	Connection int64
	Name       string
	Scopes     []string
	Compact    bool
	Member     identity
	// Admin: 管理狀態 was ticked by an administrator.
	Admin  bool
	Origin string
}

func (c aiCaller) may(scope string) bool { return slices.Contains(c.Scopes, scope) }

// aiVerify finds the connection of a token, under the conditions a session
// has to meet as well (protect).
func (s *Server) aiVerify(ctx context.Context, token string, r *http.Request) (*auth.TokenInfo, error) {
	var c aiCaller
	var expires time.Time
	var role string
	u := &c.Member
	err := s.S.DB.QueryRow(ctx, `SELECT c.id,c.name,c.scopes,c.compact,t.expires_at,u.id,u.username,u.display_name,u.role,u.status,u.otp_status,u.auth_version,u.created_at
		FROM ai_tokens t JOIN ai_connections c ON c.id=t.connection_id JOIN users u ON u.id=c.user_id
		WHERE t.hash=$1 AND t.kind IN ('access','key') AND t.expires_at>now() AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at>now())
		AND u.status='active' AND u.otp_status='enabled' AND c.auth_version=u.auth_version AND (NOT u.email_verification_required OR u.email_verified_at IS NOT NULL)
		AND (u.role='admin' OR `+aiOpen+`)`, security.Hash(token)).
		Scan(&c.Connection, &c.Name, &c.Scopes, &c.Compact, &expires, &u.ID, &u.Username, &u.DisplayName, &role, &u.Status, &u.OTPStatus, &u.AuthVersion, &u.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, auth.ErrInvalidToken
	}
	if err != nil {
		log.Printf("ai token check: %v", err)
		return nil, errors.New("暫時無法確認連線，請稍後再試")
	}
	u.Role = "member"
	c.Admin = role == "admin" && c.may(aiauth.ScopeAdmin)
	if role != "admin" {
		c.Scopes = slices.DeleteFunc(c.Scopes, func(v string) bool { return v == aiauth.ScopeAdmin })
	}
	c.Origin = s.canonicalOrigin(r)
	// How lately it was used is shown to the minute.
	if _, err = s.S.DB.Exec(ctx, `UPDATE ai_connections SET last_used_at=now() WHERE id=$1 AND (last_used_at IS NULL OR last_used_at<now()-interval '1 minute')`, c.Connection); err != nil {
		log.Printf("ai last use: %v", err)
	}
	return &auth.TokenInfo{Scopes: c.Scopes, Expiration: expires, UserID: strconv.FormatInt(u.ID, 10), Extra: map[string]any{"caller": c}}, nil
}

// aiTidy forgets what is over, at most once an hour.
func (s *Server) aiTidy(ctx context.Context) {
	s.mu.Lock()
	due := time.Since(s.aiTidied) > time.Hour
	if due {
		s.aiTidied = time.Now()
	}
	s.mu.Unlock()
	if !due {
		return
	}
	for _, q := range []string{
		`DELETE FROM ai_calls WHERE at<now()-interval '30 days'`,
		`DELETE FROM ai_codes WHERE expires_at<now()-interval '1 day'`,
		`DELETE FROM ai_tokens WHERE expires_at<now()-interval '1 day' OR replaced_at<now()-interval '7 days'`,
		`DELETE FROM ai_connections WHERE revoked_at<now()-interval '30 days'`,
		// One nobody ever agreed to goes after a week.
		`DELETE FROM ai_clients c WHERE NOT EXISTS(SELECT 1 FROM ai_connections x WHERE x.client_id=c.id) AND NOT EXISTS(SELECT 1 FROM ai_codes x WHERE x.client_id=c.id)
			AND fetched_at<now()-CASE WHEN fetched_at=created_at THEN interval '7 days' ELSE interval '90 days' END`,
	} {
		if _, err := s.S.DB.Exec(ctx, q); err != nil {
			log.Printf("ai tidy: %v", err)
			return
		}
	}
}
