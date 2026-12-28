package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"twstock/internal/aiauth"
	"twstock/internal/security"
)

// aiFixture is an administrator, and ordinary members made as needed.
type aiFixture struct {
	*recoveryFixture
	t *testing.T
}

func aiSetup(t *testing.T) *aiFixture {
	t.Helper()
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	return &aiFixture{recoverySetup(t), t}
}

// member signs in somebody new.
func (f *aiFixture) member(name string) (*otpTestClient, int64) {
	f.t.Helper()
	ctx := context.Background()
	var id int64
	if err := f.app.S.DB.QueryRow(ctx, `INSERT INTO users(username,password_hash,display_name,email,email_verified_at,status,role,otp_status,otp_enabled_at) VALUES($1,'unused',$1,$1||'@example.test',now(),'active','member','enabled',now()) RETURNING id`, name).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	c := newOTPTestClient()
	c.csrf = "csrf-" + name
	f.sql(f.t, `INSERT INTO sessions(token_hash,user_id,csrf,expires_at,otp_verified_at,auth_version) SELECT $1,id,$3,now()+interval '1 day',now(),auth_version FROM users WHERE id=$2`, security.Hash("session-"+name), id, c.csrf)
	at, _ := url.Parse(f.srv.URL)
	if c.client.Jar == nil {
		c.client.Jar, _ = cookiejar.New(nil)
	}
	c.client.Jar.SetCookies(at, []*http.Cookie{{Name: "twstock_session", Value: "session-" + name, Path: "/"}})
	return c, id
}

func (f *aiFixture) call(c *otpTestClient, method, path string, body any, want int) map[string]any {
	f.t.Helper()
	status, out := otpHTTP(f.t, c, f.srv.URL, method, path, body)
	if status != want {
		f.t.Fatalf("%s %s: %d %v", method, path, status, out)
	}
	return out
}

// form posts as software does: no cookies.
func (f *aiFixture) form(path string, values url.Values) (int, map[string]any) {
	f.t.Helper()
	r, err := http.PostForm(f.srv.URL+path, values)
	if err != nil {
		f.t.Fatal(err)
	}
	defer r.Body.Close()
	out := map[string]any{}
	json.NewDecoder(r.Body).Decode(&out)
	return r.StatusCode, out
}

func (f *aiFixture) register(name string, redirects ...string) (int, map[string]any) {
	f.t.Helper()
	b, _ := json.Marshal(map[string]any{"client_name": name, "redirect_uris": redirects})
	r, err := http.Post(f.srv.URL+"/oauth/register", "application/json", bytes.NewReader(b))
	if err != nil {
		f.t.Fatal(err)
	}
	defer r.Body.Close()
	out := map[string]any{}
	json.NewDecoder(r.Body).Decode(&out)
	return r.StatusCode, out
}

const aiVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

const claudeBack = "https://claude.ai/api/mcp/auth_callback"

func (f *aiFixture) ask(client, redirect string, more ...string) url.Values {
	q := url.Values{"response_type": {"code"}, "client_id": {client}, "redirect_uri": {redirect}, "state": {"s-1"}, "scope": {"read run manage"},
		"code_challenge": {aiauth.Challenge(aiVerifier)}, "code_challenge_method": {"S256"}, "resource": {f.srv.URL + "/mcp"}}
	for i := 0; i+1 < len(more); i += 2 {
		q.Set(more[i], more[i+1])
	}
	return q
}

// agree has the member allow it and gives the code.
func (f *aiFixture) agree(c *otpTestClient, q url.Values, scopes []string, more map[string]any) string {
	f.t.Helper()
	body := map[string]any{"query": q.Encode(), "allow": true, "scopes": scopes}
	for k, v := range more {
		body[k] = v
	}
	back, _ := url.Parse(f.call(c, "POST", "/ai/authorize", body, 200)["redirect"].(string))
	if back.Query().Get("iss") != f.srv.URL || back.Query().Get("state") != q.Get("state") || back.Query().Get("code") == "" {
		f.t.Fatal(back)
	}
	return back.Query().Get("code")
}

func (f *aiFixture) tokens(client, redirect, code string) (int, map[string]any) {
	return f.form("/oauth/token", url.Values{"grant_type": {"authorization_code"}, "client_id": {client}, "redirect_uri": {redirect}, "code": {code}, "code_verifier": {aiVerifier}, "resource": {f.srv.URL + "/mcp"}})
}

// connect goes the whole way and gives the tokens.
func (f *aiFixture) connect(c *otpTestClient, scopes ...string) map[string]any {
	f.t.Helper()
	_, client := f.register("Claude", claudeBack)
	id := client["client_id"].(string)
	status, out := f.tokens(id, claudeBack, f.agree(c, f.ask(id, claudeBack), scopes, nil))
	if status != 200 {
		f.t.Fatal(status, out)
	}
	out["client_id"] = id
	return out
}

type bearer struct{ token string }

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(r)
}

// session opens /mcp with the official client.
func (f *aiFixture) session(token string) (*mcp.ClientSession, error) {
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	return client.Connect(context.Background(), &mcp.StreamableClientTransport{Endpoint: f.srv.URL + "/mcp", HTTPClient: &http.Client{Transport: bearer{token}}, MaxRetries: -1}, nil)
}

func (f *aiFixture) open(token string) *mcp.ClientSession {
	f.t.Helper()
	s, err := f.session(token)
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { s.Close() })
	return s
}

// use calls a tool; failed is whether it answered with an error.
func (f *aiFixture) use(s *mcp.ClientSession, tool string, args map[string]any) (string, bool) {
	f.t.Helper()
	r, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: tool, Arguments: args})
	if err != nil {
		f.t.Fatalf("%s: %v", tool, err)
	}
	return r.Content[0].(*mcp.TextContent).Text, r.IsError
}

// rest lets a minute pass for the calls counted.
func (f *aiFixture) rest() {
	f.app.mu.Lock()
	defer f.app.mu.Unlock()
	f.app.limits = nil
}

func (f *aiFixture) answer(s *mcp.ClientSession, tool string, args map[string]any) map[string]any {
	f.t.Helper()
	text, failed := f.use(s, tool, args)
	out := map[string]any{}
	if failed || json.Unmarshal([]byte(text), &out) != nil {
		f.t.Fatalf("%s %v: %s", tool, args, text)
	}
	return out
}

func (f *aiFixture) mcpStatus(token string, change func(*http.Request)) (*http.Response, string) {
	f.t.Helper()
	r, _ := http.NewRequest("POST", f.srv.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	r.Header.Set("MCP-Protocol-Version", "2025-11-25")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	if change != nil {
		change(r)
	}
	out, err := http.DefaultClient.Do(r)
	if err != nil {
		f.t.Fatal(err)
	}
	defer out.Body.Close()
	b, _ := io.ReadAll(out.Body)
	return out, string(b)
}

// How an AI is let in, and all the ways it is not.
func TestAIConnect(t *testing.T) {
	f := aiSetup(t)
	// Nobody is told more than where to sign in.
	res, _ := f.mcpStatus("", nil)
	if res.StatusCode != 401 || !strings.Contains(res.Header.Get("WWW-Authenticate"), `resource_metadata="`+f.srv.URL+`/.well-known/oauth-protected-resource/mcp"`) {
		t.Fatal(res.StatusCode, res.Header)
	}
	for path, want := range map[string]map[string]any{
		"/.well-known/oauth-protected-resource/mcp": {"resource": f.srv.URL + "/mcp"},
		"/.well-known/oauth-protected-resource":     {"resource": f.srv.URL + "/mcp"},
		"/.well-known/oauth-authorization-server":   {"issuer": f.srv.URL, "client_id_metadata_document_supported": true, "authorization_response_iss_parameter_supported": true, "token_endpoint": f.srv.URL + "/oauth/token"},
	} {
		r, err := http.Get(f.srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]any{}
		json.NewDecoder(r.Body).Decode(&got)
		r.Body.Close()
		for k, v := range want {
			if got[k] != v {
				t.Fatal(path, k, got)
			}
		}
	}

	// ChatGPT reads the document of the server's own address; what is not there is no page
	// of the site, which it would take for the document.
	for path, want := range map[string]int{"/.well-known/oauth-authorization-server/mcp": 200, "/.well-known/openid-configuration": 404,
		"/.well-known/openid-configuration/mcp": 404, "/mcp/.well-known/openid-configuration": 404} {
		r, err := http.Get(f.srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]any{}
		json.NewDecoder(r.Body).Decode(&got)
		r.Body.Close()
		if r.StatusCode != want || want == 200 && got["issuer"] != f.srv.URL {
			t.Fatal(path, r.StatusCode, got)
		}
	}

	// Software of a site nobody let in waits for an administrator.
	status, out := f.register("新的 AI", "https://new-ai.example/callback")
	if status != 400 || out["error"] != "invalid_redirect_uri" || !strings.Contains(out["error_description"].(string), "還沒有核准") {
		t.Fatal(status, out)
	}
	for _, bad := range []string{"http://claude.ai/cb", "myapp://cb", "https://claude.ai/cb#x"} {
		if status, out = f.register("壞的", bad); status != 400 {
			t.Fatal(bad, status, out)
		}
	}
	sites := f.call(f.client, "GET", "/admin/ai/settings", nil, 200)["sites"].([]any)
	if len(sites) != 1 || sites[0].(map[string]any)["host"] != "new-ai.example" || sites[0].(map[string]any)["state"] != "pending" || sites[0].(map[string]any)["name"] != "新的 AI" {
		t.Fatal(sites)
	}
	f.call(f.client, "PUT", "/admin/ai/sites/new-ai.example", map[string]any{"state": "allowed"}, 200)
	if status, out = f.register("新的 AI", "https://new-ai.example/callback"); status != 201 {
		t.Fatal(status, out)
	}
	f.call(f.client, "PUT", "/admin/ai/sites/unknown.example", map[string]any{"state": "allowed"}, 404)

	_, client := f.register("Claude", claudeBack)
	id := client["client_id"].(string)
	page := f.call(f.client, "GET", "/ai/authorize?"+f.ask(id, claudeBack).Encode(), nil, 200)
	if c := page["client"].(map[string]any); c["software"] != "claude" || c["host"] != "claude.ai" || len(page["before"].([]any)) != 0 {
		t.Fatal(page)
	}
	// Never sent back to where it did not register, nor by an unknown client.
	for _, q := range []url.Values{f.ask(id, "https://claude.ai/other"), f.ask(id, "https://evil.example/cb"), f.ask("ai_unknown", claudeBack), f.ask("", claudeBack)} {
		f.call(f.client, "GET", "/ai/authorize?"+q.Encode(), nil, 400)
		f.call(f.client, "POST", "/ai/authorize", map[string]any{"query": q.Encode(), "allow": true}, 400)
	}
	// What is wrong with the request itself goes back to the software.
	for want, q := range map[string]url.Values{"unsupported_response_type": f.ask(id, claudeBack, "response_type", "token"), "invalid_request": f.ask(id, claudeBack, "code_challenge_method", "plain"), "invalid_target": f.ask(id, claudeBack, "resource", "https://other.example/mcp")} {
		back := f.call(f.client, "GET", "/ai/authorize?"+q.Encode(), nil, 200)["redirect"].(string)
		if u, _ := url.Parse(back); u.Query().Get("error") != want || u.Query().Get("iss") != f.srv.URL || !strings.HasPrefix(back, claudeBack) {
			t.Fatal(want, back)
		}
	}
	back := f.call(f.client, "POST", "/ai/authorize", map[string]any{"query": f.ask(id, claudeBack).Encode(), "allow": false}, 200)["redirect"].(string)
	if u, _ := url.Parse(back); u.Query().Get("error") != "access_denied" || u.Query().Get("code") != "" {
		t.Fatal(back)
	}
	// The page needs the member's own session and its token.
	if status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/ai/authorize", map[string]any{"query": f.ask(id, claudeBack).Encode(), "allow": true}); status != 401 {
		t.Fatal(status)
	}

	// A code works once, for the software and the address it was made for.
	code := f.agree(f.client, f.ask(id, claudeBack), []string{"run"}, nil)
	for name, v := range map[string]url.Values{
		"verifier": {"code_verifier": {strings.Repeat("x", 50)}}, "client": {"client_id": {"ai_other"}}, "redirect": {"redirect_uri": {"https://claude.ai/other"}}, "resource": {"resource": {"https://other.example/mcp"}}, "grant": {"grant_type": {"password"}},
	} {
		q := url.Values{"grant_type": {"authorization_code"}, "client_id": {id}, "redirect_uri": {claudeBack}, "code": {code}, "code_verifier": {aiVerifier}}
		for k := range v {
			q.Set(k, v.Get(k))
		}
		if status, out := f.form("/oauth/token", q); status != 400 {
			t.Fatal(name, status, out)
		}
	}
	status, first := f.tokens(id, claudeBack, code)
	if status != 200 || first["scope"] != "read run" || first["token_type"] != "Bearer" {
		t.Fatal(status, first)
	}
	if res, body := f.mcpStatus(first["access_token"].(string), nil); res.StatusCode != 200 || !strings.Contains(body, "find_fields") || strings.Contains(body, "delete_item") || strings.Contains(body, "site_status") {
		t.Fatal(res.StatusCode, body[:min(300, len(body))])
	}
	// The same code again: somebody has a copy, and what it opened is closed.
	if status, out = f.tokens(id, claudeBack, code); status != 400 || out["error"] != "invalid_grant" {
		t.Fatal(status, out)
	}
	if res, _ := f.mcpStatus(first["access_token"].(string), nil); res.StatusCode != 401 {
		t.Fatal("a doubtful connection still works")
	}
	// A code that waited too long.
	code = f.agree(f.client, f.ask(id, claudeBack), nil, nil)
	f.sql(t, `UPDATE ai_codes SET expires_at=now()-interval '1 second' WHERE hash=$1`, security.Hash(code))
	if status, _ = f.tokens(id, claudeBack, code); status != 400 {
		t.Fatal(status)
	}

	// Renewing: the old token has a minute's grace, then it closes everything.
	got := f.connect(f.client, "run", "manage")
	renew := func(token string) (int, map[string]any) {
		return f.form("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "client_id": {got["client_id"].(string)}, "refresh_token": {token}})
	}
	old := got["refresh_token"].(string)
	status, next := renew(old)
	if status != 200 || next["refresh_token"] == old || next["scope"] != "read run manage" {
		t.Fatal(status, next)
	}
	if status, _ = renew(old); status != 200 {
		t.Fatal("a lost answer cannot be asked for again")
	}
	f.sql(t, `UPDATE ai_tokens SET replaced_at=now()-interval '2 minutes' WHERE hash=$1`, security.Hash(old))
	if status, out = renew(old); status != 400 || out["error"] != "invalid_grant" {
		t.Fatal(status, out)
	}
	if status, _ = renew(next["refresh_token"].(string)); status != 400 {
		t.Fatal("a copied token's connection goes on")
	}
	if res, _ := f.mcpStatus(next["access_token"].(string), nil); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	// Not another software's token, nor one it gave back.
	got = f.connect(f.client)
	if status, _ = f.form("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "client_id": {"ai_other"}, "refresh_token": {got["refresh_token"].(string)}}); status != 400 {
		t.Fatal(status)
	}
	if status, _ = f.form("/oauth/revoke", url.Values{"token": {got["access_token"].(string)}}); status != 200 {
		t.Fatal(status)
	}
	if status, _ = f.form("/oauth/revoke", url.Values{"token": {"nothing"}}); status != 200 {
		t.Fatal(status)
	}
	if res, _ := f.mcpStatus(got["access_token"].(string), nil); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	// Only in the header, and never from another site's page.
	got = f.connect(f.client)
	token := got["access_token"].(string)
	if res, _ := f.mcpStatus("", func(r *http.Request) { r.URL.RawQuery = "access_token=" + token }); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	for origin, want := range map[string]int{"https://evil.example": 403, "https://claude.ai": 200, "https://new-ai.example": 200, f.srv.URL: 200, "http://localhost:3000": 200} {
		if res, _ := f.mcpStatus(token, func(r *http.Request) { r.Header.Set("Origin", origin) }); res.StatusCode != want {
			t.Fatal(origin, res.StatusCode)
		}
	}
	for host, want := range map[string]int{"evil.example": 403, "host.docker.internal:8080": 200} {
		if res, _ := f.mcpStatus(token, func(r *http.Request) { r.Host = host }); res.StatusCode != want {
			t.Fatal(host, res.StatusCode)
		}
	}
	if r, _ := http.NewRequest("GET", f.srv.URL+"/api/v1/auth/me", nil); r != nil {
		r.Header.Set("Authorization", "Bearer "+token)
		if out, err := http.DefaultClient.Do(r); err != nil || out.StatusCode != 401 {
			t.Fatal("an AI's token opened the pages", out, err)
		}
	}

	// A new sign-in in the place of the one before.
	page = f.call(f.client, "GET", "/ai/authorize?"+f.ask(id, claudeBack).Encode(), nil, 200)
	before := page["before"].([]any)[0].(map[string]any)["id"]
	status, last := f.tokens(id, claudeBack, f.agree(f.client, f.ask(id, claudeBack), nil, map[string]any{"replaces": []any{before}}))
	if status != 200 {
		t.Fatal(status, last)
	}
	if res, _ := f.mcpStatus(token, nil); res.StatusCode != 401 {
		t.Fatal("the replaced one works")
	}

	// What ends a session ends these too.
	works := func(token string, want bool, why string) {
		t.Helper()
		if res, _ := f.mcpStatus(token, nil); (res.StatusCode == 200) != want {
			t.Fatal(why, res.StatusCode)
		}
	}
	token = last["access_token"].(string)
	works(token, true, "before")
	f.sql(t, `UPDATE users SET auth_version=auth_version+1 WHERE id=$1`, f.uid)
	works(token, false, "a changed password")
	f.sql(t, `UPDATE users SET auth_version=auth_version-1 WHERE id=$1`, f.uid)
	f.sql(t, `UPDATE users SET status='suspended' WHERE id=$1`, f.uid)
	works(token, false, "a disabled member")
	f.sql(t, `UPDATE users SET status='active' WHERE id=$1`, f.uid)
	f.sql(t, `UPDATE ai_tokens SET expires_at=now()-interval '1 second' WHERE hash=$1`, security.Hash(token))
	works(token, false, "an expired token")

	// Keeping a built-in site out ends its connections.
	got = f.connect(f.client)
	works(got["access_token"].(string), true, "new")
	f.call(f.client, "PUT", "/admin/ai/sites/claude.ai", map[string]any{"state": "blocked"}, 200)
	works(got["access_token"].(string), false, "a blocked site")
	if status, _ = f.register("Claude", claudeBack); status != 400 {
		t.Fatal(status)
	}
}

// Gemini (user, 2026-12-28) as Google's documents and developers' logs of
// December 2026 have it: one registration of six addresses, a secret with
// every request, and one refresh token for good.
func TestAIGemini(t *testing.T) {
	f := aiSetup(t)
	six := []string{}
	for _, path := range []string{"/r/", "/a/"} {
		for _, host := range []string{"oauth-redirect-sandbox", "oauth-redirect-test", "oauth-redirect"} {
			six = append(six, "https://"+host+".googleusercontent.com"+path+"user_bound_custom-mcp-52daa21ec0e98956d5f21956")
		}
	}
	post := func(body map[string]any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(body)
		r, err := http.Post(f.srv.URL+"/oauth/register", "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		out := map[string]any{}
		json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}
	// Below the path of /mcp it takes the first answer, and gives up on a 404.
	r, err := http.Get(f.srv.URL + "/mcp/.well-known/oauth-authorization-server")
	if err != nil {
		t.Fatal(err)
	}
	about := map[string]any{}
	json.NewDecoder(r.Body).Decode(&about)
	r.Body.Close()
	if r.StatusCode != 200 || about["issuer"] != f.srv.URL || about["registration_endpoint"] != f.srv.URL+"/oauth/register" {
		t.Fatal(r.StatusCode, about)
	}

	// Another account linking on Google's relay, alone or among Gemini's own.
	for _, bad := range [][]string{{"https://oauth-redirect.googleusercontent.com/r/somebody-else"}, append([]string{"https://oauth-redirect.googleusercontent.com/r/somebody-else"}, six...)} {
		if status, out := post(map[string]any{"client_name": "Gemini", "redirect_uris": bad}); status != 400 || out["error"] != "invalid_redirect_uri" || strings.Contains(out["error_description"].(string), "已通知管理員") {
			t.Fatal(status, out)
		}
	}
	if sites := f.call(f.client, "GET", "/admin/ai/settings", nil, 200)["sites"].([]any); len(sites) != 0 {
		t.Fatal("an administrator could let the whole relay in: ", sites)
	}

	status, client := post(map[string]any{"client_name": "Google", "redirect_uris": six, "token_endpoint_auth_method": "client_secret_post"})
	id, _ := client["client_id"].(string)
	secret, _ := client["client_secret"].(string)
	if status != 201 || id == "" || len(secret) < 40 || client["client_secret_expires_at"] != 0.0 || client["token_endpoint_auth_method"] != "client_secret_post" || len(client["redirect_uris"].([]any)) != 6 {
		t.Fatal(status, client)
	}
	var kept string
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT secret_hash FROM ai_clients WHERE id=$1`, id).Scan(&kept); err != nil || kept != security.Hash(secret) {
		t.Fatal(kept, err)
	}
	back := "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-52daa21ec0e98956d5f21956"
	ask := f.ask(id, back)
	ask.Del("resource") // Google's documents name none
	page := f.call(f.client, "GET", "/ai/authorize?"+ask.Encode(), nil, 200)
	if c := page["client"].(map[string]any); c["software"] != "gemini" || c["software_name"] != "Gemini" || c["host"] != "oauth-redirect.googleusercontent.com" {
		t.Fatal(page)
	}
	code := f.agree(f.client, ask, []string{"run"}, nil)
	exchange := func(more url.Values, header func(*http.Request)) (int, map[string]any) {
		t.Helper()
		r, _ := http.NewRequest("POST", f.srv.URL+"/oauth/token", strings.NewReader(more.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if header != nil {
			header(r)
		}
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		out := map[string]any{}
		json.NewDecoder(res.Body).Decode(&out)
		return res.StatusCode, out
	}
	form := func(more ...string) url.Values {
		q := url.Values{"grant_type": {"authorization_code"}, "client_id": {id}, "redirect_uri": {back}, "code": {code}, "code_verifier": {aiVerifier}}
		for i := 0; i+1 < len(more); i += 2 {
			q.Set(more[i], more[i+1])
		}
		return q
	}
	// Without its secret, or with another, nothing is given and the code is still good.
	for _, q := range []url.Values{form(), form("client_secret", "guess"), form("client_id", "")} {
		if status, out := exchange(q, nil); status != 401 || out["error"] != "invalid_client" {
			t.Fatal(status, out)
		}
	}
	if status, _ := exchange(form(), func(r *http.Request) { r.SetBasicAuth("ai_other", secret) }); status != 401 {
		t.Fatal(status)
	}
	status, first := exchange(form("client_secret", secret), nil)
	if status != 200 || first["token_type"] != "Bearer" || first["scope"] != "read run" {
		t.Fatal(status, first)
	}

	// The refresh token stays the same and lasts as long again.
	refresh := first["refresh_token"].(string)
	f.sql(t, `UPDATE ai_tokens SET expires_at=now()+interval '1 day' WHERE hash=$1`, security.Hash(refresh))
	last := first["access_token"].(string)
	for i := range 3 {
		q := url.Values{"grant_type": {"refresh_token"}, "client_id": {id}, "client_secret": {secret}, "refresh_token": {refresh}}
		header := func(*http.Request) {}
		if i == 2 { // the same in a header
			q.Del("client_id")
			q.Del("client_secret")
			header = func(r *http.Request) { r.SetBasicAuth(url.QueryEscape(id), url.QueryEscape(secret)) }
		}
		status, next := exchange(q, header)
		if status != 200 || next["refresh_token"] != refresh || next["access_token"] == last {
			t.Fatal(i, status, next)
		}
		last = next["access_token"].(string)
		f.sql(t, `UPDATE ai_tokens SET created_at=created_at-interval '1 hour'`)
	}
	var days float64
	var many int
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT extract(epoch FROM max(expires_at)-now())/86400,count(*) FROM ai_tokens WHERE kind='refresh'`).Scan(&days, &many); err != nil || many != 1 || days < 59 {
		t.Fatal(days, many, err)
	}
	if res, body := f.mcpStatus(last, nil); res.StatusCode != 200 || !strings.Contains(body, "find_fields") {
		t.Fatal(res.StatusCode, body[:min(300, len(body))])
	}
	if status, _ := exchange(url.Values{"grant_type": {"refresh_token"}, "client_id": {id}, "refresh_token": {refresh}}, nil); status != 401 {
		t.Fatal("renewed without the secret")
	}

	// One that asks for no secret gets none.
	if status, out := post(map[string]any{"client_name": "Google", "redirect_uris": six}); status != 201 || out["client_secret"] != nil || out["token_endpoint_auth_method"] != "none" {
		t.Fatal(status, out)
	}
	// Keeping one of the relay's hosts out ends it.
	f.call(f.client, "PUT", "/admin/ai/sites/oauth-redirect.googleusercontent.com", map[string]any{"state": "blocked"}, 200)
	if res, _ := f.mcpStatus(last, nil); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	f.call(f.client, "PUT", "/admin/ai/sites/oauth-redirect.googleusercontent.com", map[string]any{"state": "allowed"}, 200)
	if status, _ := post(map[string]any{"client_name": "Gemini", "redirect_uris": []string{"https://oauth-redirect.googleusercontent.com/r/somebody-else"}}); status != 400 {
		t.Fatal("letting the site in again let everybody on the relay in")
	}
}

// A member before and after it is opened to them; keys; and who sees what.
func TestAIPages(t *testing.T) {
	f := aiSetup(t)
	amy, amyID := f.member("amy")
	bob, _ := f.member("bob")
	if got := f.call(amy, "GET", "/ai/summary", nil, 200); got["open"] != false || got["connected"] != 0.0 {
		t.Fatal(got)
	}
	key := map[string]any{"name": "我的 LM Studio", "software": "local", "scopes": []string{"run", "admin"}, "compact": true, "days": 90}
	for _, x := range []struct{ method, path string }{{"GET", "/ai/connections"}, {"POST", "/ai/keys"}, {"GET", "/ai/calls"}, {"GET", "/ai/authorize"}, {"POST", "/ai/authorize"}, {"PUT", "/ai/connections/1"}, {"DELETE", "/ai/connections/1"},
		{"GET", "/admin/ai/connections"}, {"GET", "/admin/ai/calls"}, {"GET", "/admin/ai/settings"}, {"PUT", "/admin/ai/settings"}, {"PUT", "/admin/ai/sites/claude.ai"}, {"DELETE", "/admin/ai/connections/1"}} {
		f.call(amy, x.method, x.path, key, 403)
		if status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, x.method, x.path, key); status != 401 {
			t.Fatal(x, status)
		}
	}
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": true}, 200)
	if got := f.call(amy, "GET", "/ai/summary", nil, 200); got["open"] != true {
		t.Fatal(got)
	}
	for _, x := range []struct{ method, path string }{{"GET", "/admin/ai/connections"}, {"GET", "/admin/ai/calls"}, {"PUT", "/admin/ai/settings"}, {"DELETE", "/admin/ai/connections/1"}} {
		f.call(amy, x.method, x.path, key, 403)
	}
	for field, bad := range map[string]any{"name": "", "software": "nothing", "days": 7, "scopes": []string{"root"}} {
		body := map[string]any{}
		for k, v := range key {
			body[k] = v
		}
		body[field] = bad
		f.call(amy, "POST", "/ai/keys", body, 400)
	}
	made := f.call(amy, "POST", "/ai/keys", key, 201)
	secret := made["key"].(string)
	list := f.call(amy, "GET", "/ai/connections", nil, 200)
	one := list["items"].([]any)[0].(map[string]any)
	if scopes := one["scopes"].([]any); len(scopes) != 2 || scopes[1] != "run" || one["state"] != "waiting" || one["compact"] != true || one["kind"] != "key" {
		t.Fatal(one)
	}
	if b, _ := json.Marshal(list); strings.Contains(string(b), secret) || strings.Contains(string(b), security.Hash(secret)) {
		t.Fatal("the list gives the key away")
	}
	s := f.open(secret)
	tools, err := s.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, tool := range tools.Tools {
		names = append(names, tool.Name)
	}
	if len(names) > 15 || !slices.Contains(names, "run_screening") || slices.Contains(names, "heatmap") || slices.Contains(names, "delete_item") {
		t.Fatal(names)
	}
	f.answer(s, "find_fields", map[string]any{"query": "外資"})
	if text, failed := f.use(s, "find_fields", map[string]any{"query": "外資 均線 收盤"}); failed || !strings.Contains(text, "foreign_capital5") || !strings.Contains(text, "sma") {
		t.Fatal(text)
	}
	if text, failed := f.use(s, "my_items", map[string]any{"kind": "選股範本", "id": 12345}); !failed || !strings.Contains(text, "找不到") {
		t.Fatal(text)
	}
	calls := f.call(amy, "GET", "/ai/calls", nil, 200)
	if calls["total"] != 3.0 || calls["items"].([]any)[0].(map[string]any)["ok"] != false || calls["items"].([]any)[2].(map[string]any)["detail"] != "外資" {
		t.Fatal(calls)
	}
	if got := f.call(bob, "GET", "/ai/calls", nil, 200); got["total"] != 0.0 {
		t.Fatal("bob sees amy's", got)
	}
	id := aiID(made["id"])
	change := map[string]any{"name": "改名", "scopes": []string{"read"}, "compact": false}
	f.call(bob, "PUT", "/ai/connections/"+id, change, 404)
	f.call(bob, "DELETE", "/ai/connections/"+id, nil, 404)
	f.call(amy, "PUT", "/ai/connections/"+id, change, 200)
	// The change holds from the next call.
	if text, failed := f.use(s, "run_screening", map[string]any{"screener": 1}); !failed {
		t.Fatal(text)
	}
	if got := f.call(amy, "GET", "/ai/summary", nil, 200); got["connected"] != 1.0 {
		t.Fatal(got)
	}

	// 「AI 管理」: everybody, those without any too, and nothing secret.
	all := f.call(f.client, "GET", "/admin/ai/connections", nil, 200)
	if all["total"] != 3.0 || all["totals"].(map[string]any)["connections"] != 1.0 || all["totals"].(map[string]any)["members"] != 1.0 || all["totals"].(map[string]any)["software"].(map[string]any)["local"] != 1.0 {
		t.Fatal(all["totals"], all["total"])
	}
	if b, _ := json.Marshal(all); strings.Contains(string(b), "@example") || strings.Contains(string(b), security.Hash(secret)) || strings.Contains(string(b), secret) {
		t.Fatal(string(b))
	}
	for query, want := range map[string]float64{"?show=connected": 1, "?show=none": 2, "?q=AMY": 1, "?software=local": 1, "?software=claude": 0, "?show=problem": 0} {
		if got := f.call(f.client, "GET", "/admin/ai/connections"+query, nil, 200)["total"]; got != want {
			t.Fatal(query, got)
		}
	}
	if got := f.call(f.client, "GET", "/admin/ai/calls?user="+jsonNumber(float64(amyID))+"&result=failed", nil, 200); got["total"] != 2.0 || got["items"].([]any)[0].(map[string]any)["member"] != "amy" {
		t.Fatal(got)
	}
	f.sql(t, `UPDATE ai_connections SET expires_at=now()+interval '3 days' WHERE id=$1`, made["id"])
	state := func(want string) {
		t.Helper()
		if got := f.call(amy, "GET", "/ai/connections", nil, 200)["items"].([]any)[0].(map[string]any)["state"]; got != want {
			t.Fatal(got, want)
		}
	}
	state("expiring")
	f.sql(t, `UPDATE ai_connections SET expires_at=now()+interval '80 days',last_used_at=now()-interval '31 days' WHERE id=$1`, made["id"])
	state("idle")
	f.sql(t, `UPDATE users SET auth_version=auth_version+1 WHERE id=$1`, amyID)
	f.sql(t, `UPDATE sessions SET auth_version=auth_version+1 WHERE user_id=$1`, amyID)
	state("changed")
	if got := f.call(f.client, "GET", "/admin/ai/connections?show=problem", nil, 200)["total"]; got != 1.0 {
		t.Fatal(got)
	}
	f.sql(t, `UPDATE ai_connections SET auth_version=auth_version+1,expires_at=now()-interval '1 second' WHERE id=$1`, made["id"])
	state("expired")
	if res, _ := f.mcpStatus(secret, nil); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	f.sql(t, `UPDATE ai_connections SET expires_at=now()+interval '80 days' WHERE id=$1`, made["id"])
	if res, _ := f.mcpStatus(secret, nil); res.StatusCode != 200 {
		t.Fatal(res.StatusCode)
	}
	// Closed again for members: theirs rest, and come back with it.
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": false}, 200)
	if res, _ := f.mcpStatus(secret, nil); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	f.call(f.client, "PUT", "/admin/ai/settings", map[string]any{"open": true}, 200)
	f.call(f.client, "DELETE", "/admin/ai/connections/"+id, nil, 200)
	state("revoked")
	if res, _ := f.mcpStatus(secret, nil); res.StatusCode != 401 {
		t.Fatal(res.StatusCode)
	}
	if f.count(t, `SELECT count(*) FROM ai_tokens WHERE connection_id=$1`, made["id"]) != 0 || f.count(t, `SELECT count(*) FROM member_audit WHERE user_id=$1 AND action IN ('ai_key','ai_disconnect')`, amyID) != 2 {
		t.Fatal("not noted")
	}
	if n := f.count(t, `SELECT count(*) FROM ai_tokens WHERE hash LIKE 'mp%'`); n != 0 {
		t.Fatal("a token is kept as it is")
	}
}

// Every route of the site is some tool's, or has a reason not to be.
func TestAIRoutes(t *testing.T) {
	src, err := os.ReadFile("server.go")
	if err != nil {
		t.Fatal(err)
	}
	tools := map[string]bool{}
	for _, tool := range aiTools {
		if tools[tool.Name] {
			t.Error("twice:", tool.Name)
		}
		tools[tool.Name] = true
		if !regexp.MustCompile(`^[a-z_]{3,40}$`).MatchString(tool.Name) || tool.Title == "" || tool.Text == "" || tool.Run == nil || !slices.Contains(aiauth.Scopes, tool.Scope) {
			t.Error("incomplete:", tool.Name)
		}
		for _, p := range tool.Params {
			if p.Text == "" || p.Type == "" || p.Type == "array" && p.Items == "" {
				t.Error("incomplete:", tool.Name, p.Name)
			}
		}
	}
	routes, used := map[string]bool{}, map[string]bool{}
	for _, m := range regexp.MustCompile(`mux\.HandleFunc\("([A-Z]+ /api/v1/[^"]+)"`).FindAllStringSubmatch(string(src), -1) {
		routes[m[1]] = true
		to, ok := aiRoutes[m[1]]
		if !ok {
			t.Errorf("%s：新的介面要在 ai_routes.go 寫明由哪個工具提供，或為什麼不提供", m[1])
			continue
		}
		if strings.HasPrefix(to, "不提供：") {
			continue
		}
		for _, name := range strings.Split(to, "、") {
			if !tools[name] {
				t.Errorf("%s: no tool %q", m[1], name)
			}
			used[name] = true
		}
	}
	for route := range aiRoutes {
		if !routes[route] {
			t.Errorf("%s is no route any more", route)
		}
	}
	for name := range tools {
		// read_manual reads what the program itself has (internal/aiplugin).
		if !used[name] && name != "read_manual" {
			t.Errorf("no route names the tool %s", name)
		}
	}
	if len(routes) < 250 {
		t.Fatal("read only", len(routes), "routes")
	}
}

// An answer keeps to the room there is, and a condition stays as it is.
func TestAIText(t *testing.T) {
	rows := []any{}
	for i := range 3000 {
		rows = append(rows, map[string]any{"代號": "2330", "名稱": "台積電", "收盤": json.Number("2120"), "日期": "2026-12-24", "空": nil, "n": i})
	}
	condition := map[string]any{"op": "and", "children": []any{map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": 1}, "upper": nil}, map[string]any{"op": "gt", "left": map[string]any{}, "right": map[string]any{"value": 2}}}}
	for _, compact := range []bool{false, true} {
		text := aiText(map[string]any{"股票": slices.Clone(rows), "內容": aiPlain(condition)}, compact)
		limit := aiAnswer
		if compact {
			limit = aiAnswerCompact
		}
		n := len([]rune(text))
		if n > limit || n < limit*7/10 {
			t.Fatal(compact, n)
		}
		var out struct {
			Stocks  aiTable        `json:"股票"`
			Content map[string]any `json:"內容"`
		}
		if err := json.Unmarshal([]byte(text), &out); err != nil {
			t.Fatal(err, text[:200])
		}
		if strings.Join(out.Stocks.Columns, ",") != "日期,代號,名稱,收盤,n" || out.Stocks.Note == "" || len(out.Content["children"].([]any)) != 2 {
			t.Fatal(out.Stocks.Columns, out.Stocks.Note, out.Content)
		}
	}
	if text := aiText(strings.Repeat("長", 90000), false); len([]rune(text)) != 90000 {
		// A plain sentence is only ever the site's own, and short.
		t.Fatal(len(text))
	}
	if got := aiText(map[string]any{"文": strings.Repeat("長", 90000)}, true); len([]rune(got)) > aiAnswerCompact || !strings.Contains(got, "省略") {
		t.Fatal(len([]rune(got)))
	}
}

// Somebody who keeps asking uses up their own turns, not everybody's.
func TestAIAskedTooOften(t *testing.T) {
	f := aiSetup(t)
	post := func(path, kind, from, body string) int {
		t.Helper()
		r, _ := http.NewRequest("POST", f.srv.URL+path, strings.NewReader(body))
		r.Header.Set("Content-Type", kind)
		r.Header.Set("CF-Connecting-IP", from)
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	for _, x := range []struct {
		path, kind, body string
		most, fine       int
	}{{"/oauth/register", "application/json", `{"client_name":"Claude","redirect_uris":["` + claudeBack + `"]}`, 60, 201},
		{"/oauth/token", "application/x-www-form-urlencoded", "grant_type=refresh_token&refresh_token=x", 600, 400}} {
		for i := range x.most {
			if got := post(x.path, x.kind, "203.0.113.7", x.body); got != x.fine {
				t.Fatal(x.path, i, got)
			}
		}
		if got := post(x.path, x.kind, "203.0.113.7", x.body); got != 429 {
			t.Fatal(x.path, got)
		}
		if got := post(x.path, x.kind, "198.51.100.9", x.body); got != x.fine {
			t.Fatal("others are kept out as well", x.path, got)
		}
		for i := range x.most + 1 {
			want := x.fine
			if i == x.most {
				want = 429
			}
			if got := post(x.path, x.kind, fmt.Sprintf("2001:db8:1:2::%x", i+1), x.body); got != want {
				t.Fatal("the addresses of one network", x.path, i, got)
			}
		}
	}
}
