package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"twstock/internal/aiauth"
)

// /mcp, where an AI assistant works the site (Model Context Protocol). A tool
// does nothing of its own: it calls the same handlers the pages call, inside
// the server, as its member and as an ordinary one whatever their role. What a
// handler checks and answers therefore holds for an AI as well.

const (
	// aiAnswer is how many characters an answer has at most: Claude Code takes
	// 25,000 tokens. aiAnswerCompact is for the small models of 精簡模式.
	aiAnswer        = 40000
	aiAnswerCompact = 8000
	// aiCallsPerMinute of one connection.
	aiCallsPerMinute = 60
	// aiInside is the most a handler may answer inside the server.
	aiInside = 64 << 20
)

// aiDockerHost is this computer as an application in Docker names it: a model
// run there reaches /mcp, and nothing else, by it.
func aiDockerHost(host string) bool {
	return strings.HasPrefix(strings.ToLower(host), "host.docker.internal:")
}

func (s *Server) aiEndpoint() http.Handler {
	tools := mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server {
		info := auth.TokenInfoFromContext(r.Context())
		if info == nil {
			return nil
		}
		caller, _ := info.Extra["caller"].(aiCaller)
		return s.aiServer(caller)
		// The site has checked the host itself (validHost).
	}, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true, DisableLocalhostProtection: true, MaxRequestBodyBytes: 1 << 20, PropagateRequestCancellation: true})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodGet && r.Header.Get("Authorization") == "" && strings.Contains(r.Header.Get("Accept"), "text/html") {
			// Somebody opened the address in a browser: the page explains it.
			http.Redirect(w, r, "/?view=ai", http.StatusSeeOther)
			return
		}
		if !s.aiOriginAllowed(r) {
			fail(w, 403, "請求來源不符")
			return
		}
		opts := &auth.RequireBearerTokenOptions{}
		if origin := s.origin(r); origin != "" {
			opts.ResourceMetadataURL = origin + "/.well-known/oauth-protected-resource" + aiPath
		}
		auth.RequireBearerToken(s.aiVerify, opts)(tools).ServeHTTP(w, r)
	})
}

// aiOriginAllowed: a page of another site must not call from a browser. The
// AI services call from their servers and name no origin, an application on
// the member's computer names its own scheme.
func (s *Server) aiOriginAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" || origin == s.origin(r) {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || aiauth.Loopback(origin) {
		return err == nil
	}
	ok, err := s.aiSiteAllowed(r.Context(), strings.ToLower(u.Hostname()))
	return ok && err == nil
}

// aiParam is one argument of a tool.
type aiParam struct {
	Name, Type, Text string
	Required         bool
	Enum             []string
	// Items is the type of an array's elements; Schema replaces all of it.
	Items  string
	Schema json.RawMessage
}

type aiTool struct {
	Name, Title, Text string
	Scope             string
	// Compact: offered in 精簡模式 too.
	Compact bool
	// Destroys: something is gone, or seen by others, after it.
	Destroys bool
	Params   []aiParam
	Run      func(*aiCall) (any, error)
}

func (t aiTool) schema() json.RawMessage {
	props, required := map[string]any{}, []string{}
	for _, p := range t.Params {
		if p.Required {
			required = append(required, p.Name)
		}
		if p.Schema != nil {
			props[p.Name] = p.Schema
			continue
		}
		v := map[string]any{"type": p.Type, "description": p.Text}
		if len(p.Enum) > 0 {
			v["enum"] = p.Enum
		}
		if p.Type == "array" {
			items := map[string]any{"type": p.Items}
			v["items"] = items
		}
		props[p.Name] = v
	}
	out := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		out["required"] = required
	}
	raw, _ := json.Marshal(out)
	return raw
}

// aiOffers is whether a connection's list has a tool.
func aiOffers(c aiCaller, t aiTool) bool { return c.may(t.Scope) && (!c.Compact || t.Compact) }

// aiServer is the server with the tools a connection may use. There are only
// a few kinds of connection, so each is made once.
func (s *Server) aiServer(c aiCaller) *mcp.Server {
	key := strings.Join(c.Scopes, " ") + "|" + strconv.FormatBool(c.Compact) + strconv.FormatBool(c.Admin)
	s.mu.Lock()
	defer s.mu.Unlock()
	if server := s.aiServers[key]; server != nil {
		return server
	}
	server := mcp.NewServer(&mcp.Implementation{Name: "twstock", Title: "暮盤", Version: "1"},
		&mcp.ServerOptions{Instructions: aiInstructions(c), Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}}, PageSize: 200})
	for _, t := range aiTools {
		if !aiOffers(c, t) {
			continue
		}
		destroys, open := t.Destroys, false
		server.AddTool(&mcp.Tool{Name: t.Name, Title: t.Title, Description: t.Text, InputSchema: t.schema(),
			Annotations: &mcp.ToolAnnotations{Title: t.Title, ReadOnlyHint: t.Scope == aiauth.ScopeRead || t.Scope == aiauth.ScopeAdmin, DestructiveHint: &destroys, OpenWorldHint: &open}}, s.aiHandle(t))
	}
	// An AI may hold the list from before its member took a permission back:
	// say so instead of calling the tool unknown.
	server.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if call, ok := req.(*mcp.CallToolRequest); ok {
				if i := slices.IndexFunc(aiTools, func(t aiTool) bool { return t.Name == call.Params.Name }); i >= 0 && !aiOffers(c, aiTools[i]) {
					return s.aiHandle(aiTools[i])(ctx, call)
				}
			}
			return next(ctx, method, req)
		}
	})
	if s.aiServers == nil {
		s.aiServers = map[string]*mcp.Server{}
	}
	s.aiServers[key] = server
	return server
}

// aiCall is one use of a tool.
type aiCall struct {
	s      *Server
	ctx    context.Context
	caller aiCaller
	args   map[string]any
	// detail is what 操作紀錄 says it was about.
	detail string
}

// aiProblem is what the AI is told, and can put right.
type aiProblem struct{ message string }

func (e aiProblem) Error() string { return e.message }

func (s *Server) aiHandle(t aiTool) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if req.Extra == nil || req.Extra.TokenInfo == nil {
			return nil, errors.New("no connection")
		}
		caller, ok := req.Extra.TokenInfo.Extra["caller"].(aiCaller)
		if !ok {
			return nil, errors.New("no connection")
		}
		began := time.Now()
		c := &aiCall{s: s, ctx: ctx, caller: caller}
		out, err := c.run(t, req.Params.Arguments)
		text := ""
		if err == nil {
			text = aiText(out, caller.Compact)
		} else {
			known := aiProblem{}
			if !errors.As(err, &known) {
				log.Printf("ai tool %s: %v", t.Name, err)
				known.message = "暫時無法完成，請稍後再試"
			}
			text = known.message
		}
		s.aiNote(ctx, caller, t, c.detail, err, text, time.Since(began))
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}, IsError: err != nil}, nil
	}
}

func (c *aiCall) run(t aiTool, raw json.RawMessage) (out any, err error) {
	defer func() {
		if v := recover(); v != nil {
			log.Printf("ai tool %s panic: %v", t.Name, v)
			out, err = nil, errors.New("panic")
		}
	}()
	if !c.caller.may(t.Scope) {
		return nil, aiProblem{"這個連線沒有這項權限，請到本站「AI 連線」勾選：" + c.caller.Origin + "/?view=ai"}
	}
	if c.s.limited(c.ctx, "ai:calls:"+strconv.FormatInt(c.caller.Connection, 10), aiCallsPerMinute, time.Minute) {
		return nil, aiProblem{fmt.Sprintf("呼叫太頻繁（每分鐘最多 %d 次），請等一分鐘再繼續", aiCallsPerMinute)}
	}
	c.args = map[string]any{}
	if len(raw) > 0 && string(raw) != "null" {
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		if d.Decode(&c.args) != nil {
			return nil, aiProblem{"參數必須是一個 JSON 物件"}
		}
	}
	known := []string{}
	for _, p := range t.Params {
		known = append(known, p.Name)
		v, given := c.args[p.Name]
		if v == nil {
			delete(c.args, p.Name)
			given = false
		}
		if p.Required && !given {
			return nil, aiProblem{"缺少參數 " + p.Name + "：" + p.Text}
		}
		if text, ok := v.(string); ok && len(p.Enum) > 0 && !slices.Contains(p.Enum, text) {
			return nil, aiProblem{"參數 " + p.Name + " 只能是：" + strings.Join(p.Enum, "、")}
		}
	}
	for name := range c.args {
		if !slices.Contains(known, name) {
			return nil, aiProblem{"沒有參數 " + name + "，可用的是：" + strings.Join(known, "、")}
		}
	}
	return t.Run(c)
}

// The arguments, as the type a tool wants; models write numbers as text at times.
func (c *aiCall) text(name string) string {
	switch v := c.args[name].(type) {
	case string:
		return strings.TrimSpace(v)
	case json.Number:
		return v.String()
	}
	return ""
}

func (c *aiCall) number(name string, missing, least, most int) int {
	f, err := strconv.ParseFloat(c.text(name), 64)
	if err != nil {
		return missing
	}
	return min(max(int(f), least), most)
}

func (c *aiCall) flag(name string) bool {
	if v, ok := c.args[name].(bool); ok {
		return v
	}
	return c.text(name) == "true"
}

func (c *aiCall) list(name string) []string {
	out := []string{}
	switch v := c.args[name].(type) {
	case []any:
		for _, x := range v {
			if t := strings.TrimSpace(fmt.Sprint(x)); t != "" {
				out = append(out, t)
			}
		}
	case string:
		out = strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == '、' || r == ' ' || r == '，' })
	}
	return out
}

// aiAnswered keeps what a handler answers.
type aiAnswered struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (a *aiAnswered) Header() http.Header { return a.header }
func (a *aiAnswered) WriteHeader(status int) {
	if a.status == 0 {
		a.status = status
	}
}
func (a *aiAnswered) Write(p []byte) (int, error) {
	a.WriteHeader(200)
	if a.body.Len()+len(p) > aiInside {
		return 0, errors.New("answer too large")
	}
	return a.body.Write(p)
}

// call uses one of the site's own routes as the member; path is without /api/v1.
func (c *aiCall) call(method, path string, query url.Values, body any) (any, error) {
	return c.callAs(c.caller.Member, method, path, query, body)
}

func (c *aiCall) callAs(who identity, method, path string, query url.Values, body any) (any, error) {
	target := c.caller.Origin + "/api/v1" + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	var in bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&in).Encode(body); err != nil {
			return nil, err
		}
	}
	r, err := http.NewRequestWithContext(context.WithValue(c.ctx, aiIdentityKey, who), method, target, &in)
	if err != nil {
		return nil, err
	}
	r.RemoteAddr, r.RequestURI = "127.0.0.1:0", r.URL.RequestURI()
	r.Header.Set("Content-Type", "application/json")
	w := &aiAnswered{header: http.Header{}}
	c.s.api.ServeHTTP(w, r)
	var out any
	d := json.NewDecoder(&w.body)
	d.UseNumber()
	err = d.Decode(&out)
	if w.status >= 200 && w.status < 300 {
		if err != nil {
			return nil, fmt.Errorf("%s %s: %w", method, path, err)
		}
		return out, nil
	}
	message := ""
	if m, ok := out.(map[string]any); ok {
		message, _ = m["error"].(string)
	}
	if w.status >= 500 || message == "" {
		return nil, fmt.Errorf("%s %s: %d %s", method, path, w.status, message)
	}
	return nil, aiProblem{message}
}

func (c *aiCall) get(path string, pairs ...string) (map[string]any, error) {
	q := url.Values{}
	for i := 0; i+1 < len(pairs); i += 2 {
		if pairs[i+1] != "" {
			q.Set(pairs[i], pairs[i+1])
		}
	}
	return aiObject(c.call(http.MethodGet, path, q, nil))
}

func (c *aiCall) send(method, path string, body any) (map[string]any, error) {
	return aiObject(c.call(method, path, nil, body))
}

func aiObject(v any, err error) (map[string]any, error) {
	if err != nil {
		return nil, err
	}
	m, ok := v.(map[string]any)
	if !ok {
		return map[string]any{"items": v}, nil
	}
	return m, nil
}

// aiNote keeps the call in 操作紀錄.
func (s *Server) aiNote(ctx context.Context, c aiCaller, t aiTool, detail string, failed error, message string, took time.Duration) {
	if failed == nil {
		message = ""
	}
	cut := func(v string, n int) string {
		if r := []rune(v); len(r) > n {
			return string(r[:n]) + "…"
		}
		return v
	}
	if _, err := s.S.DB.Exec(context.WithoutCancel(ctx), `INSERT INTO ai_calls(connection_id,user_id,tool,scope,detail,ok,error,took_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
		c.Connection, c.Member.ID, t.Title, t.Scope, cut(detail, 200), failed == nil, cut(message, 300), took.Milliseconds()); err != nil {
		log.Printf("ai note: %v", err)
	}
}

// aiText writes an answer within the room there is.
func aiText(v any, compact bool) string {
	if text, ok := v.(string); ok {
		return text
	}
	limit := aiAnswer
	if compact {
		limit = aiAnswerCompact
	}
	v = aiTables(v)
	text := aiCompactJSON(v)
	for range 40 {
		n := utf8.RuneCountInString(text)
		if n <= limit {
			return text
		}
		if !aiShorten(&v, float64(limit)/float64(n)) {
			break
		}
		text = aiCompactJSON(v)
	}
	if r := []rune(text); len(r) > limit {
		text = string(r[:limit]) + "…（內容太長，已截斷；請縮小範圍再查）"
	}
	return text
}

func aiCompactJSON(v any) string {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if e.Encode(v) != nil {
		return "{}"
	}
	return strings.TrimSpace(b.String())
}
