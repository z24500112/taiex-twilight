package aiauth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestRedirects(t *testing.T) {
	registered := []string{"https://claude.ai/api/mcp/auth_callback", "http://localhost/callback", "http://127.0.0.1:3118/callback"}
	for raw, want := range map[string]bool{
		"https://claude.ai/api/mcp/auth_callback":      true,
		"https://claude.ai/api/mcp/auth_callback/":     false,
		"https://claude.ai/api/mcp/auth_callback?x=1":  false,
		"https://claude.ai.evil.example/api/mcp":       false,
		"http://claude.ai/api/mcp/auth_callback":       false,
		"http://localhost:52011/callback":              true,
		"http://127.0.0.1:9/callback":                  true,
		"http://localhost:52011/other":                 false,
		"http://[::1]:52011/callback":                  false,
		"http://localhost.evil.example:52011/callback": false,
		"http://user@localhost:52011/callback":         false,
		"https://localhost:52011/callback":             false,
		"javascript:alert(1)":                          false,
		"":                                             false,
	} {
		if got := RedirectAllowed(registered, raw); got != want {
			t.Errorf("%s: %v", raw, got)
		}
	}
	for raw, ok := range map[string]bool{"https://a.example/x": true, "http://a.example/x": false, "https://a.example/x#y": false, "myapp://x": false, "http://127.0.0.1/x": true, "https://u:p@a.example/": false} {
		if (CheckRedirect(raw) == nil) != ok {
			t.Errorf("%s: %v", raw, CheckRedirect(raw))
		}
	}
}

func TestVerifier(t *testing.T) {
	// RFC 7636, appendix B.
	verifier, challenge := "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	if Challenge(verifier) != challenge || !VerifierMatches(verifier, challenge) || !ValidChallenge(challenge) {
		t.Fatal(Challenge(verifier))
	}
	for _, v := range []string{"", "short", verifier + "x", strings.Repeat("a", 200), challenge} {
		if VerifierMatches(v, challenge) {
			t.Error(v)
		}
	}
	if ValidChallenge("abc") || ValidChallenge(challenge+"=") || ValidChallenge("") {
		t.Error("not challenges")
	}
}

func TestGrantedAndSoftware(t *testing.T) {
	if got := Granted([]string{ScopeAdmin, ScopeRun}, false); !slices.Equal(got, []string{ScopeRead, ScopeRun}) {
		t.Error(got)
	}
	if got := Granted([]string{ScopeAdmin, "root"}, true); !slices.Equal(got, []string{ScopeRead, ScopeAdmin}) {
		t.Error(got)
	}
	for _, c := range []struct {
		client Client
		want   string
	}{
		{Client{ID: "ai_1", Name: "Claude", RedirectURIs: []string{"https://claude.ai/api/mcp/auth_callback"}}, Claude},
		{Client{ID: "https://claude.ai/oauth/claude-code-client-metadata", Document: true, Name: "Claude Code", RedirectURIs: []string{"http://localhost/callback", "http://127.0.0.1/callback"}}, ClaudeCode},
		{Client{ID: "ai_2", Name: "Claude Code (twstock)", RedirectURIs: []string{"http://localhost:3118/callback"}}, ClaudeCode},
		{Client{ID: "https://chatgpt.com/oauth/client.json", Document: true, Name: "ChatGPT", RedirectURIs: []string{"https://chatgpt.com/connector_platform_oauth_redirect"}}, ChatGPT},
		{Client{ID: "ai_3", Name: "whatever", RedirectURIs: []string{"https://grok.com/connectors-oauth-exchange-code/"}}, Grok},
		// A name alone makes nobody Claude or ChatGPT.
		{Client{ID: "ai_4", Name: "ChatGPT", RedirectURIs: []string{"https://evil.example/cb"}}, Other},
		{Client{ID: "ai_5", Name: "Meta Muse", RedirectURIs: []string{"https://muse.example/cb"}}, Muse},
	} {
		if got := c.client.Software(); got != c.want {
			t.Errorf("%s: %s", c.client.ID, got)
		}
	}
}

func TestDocuments(t *testing.T) {
	body, status := "", 200
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status); w.Write([]byte(body)) }))
	defer srv.Close()
	d := NewDocuments()
	// The real one refuses this computer's own addresses.
	if _, err := d.Read(context.Background(), "https://127.0.0.1/client.json"); err == nil {
		t.Fatal("read a private address")
	}
	d.HTTP = srv.Client()
	// An address with a port is not a client's id; the test server's stands in for one.
	id := "https://software.example/client.json"
	d.HTTP.Transport = redirectAll{srv.URL, d.HTTP.Transport}
	body = `{"client_id":"` + id + `","client_name":"示範\n軟體","redirect_uris":["https://software.example/cb"],"logo_uri":"x"}`
	c, err := d.Read(context.Background(), id)
	if err != nil || c.Name != "示範 軟體" || !c.Document || c.ID != id {
		t.Fatal(c, err)
	}
	for _, bad := range []string{`{"client_id":"https://other.example/client.json","redirect_uris":["https://software.example/cb"]}`, `{"client_id":"` + id + `","redirect_uris":[]}`,
		`{"client_id":"` + id + `","redirect_uris":["http://software.example/cb"]}`, `<html>`, strings.Repeat(" ", maxDocument+2)} {
		body = bad
		if _, err := d.Read(context.Background(), id); err == nil {
			t.Error(bad[:min(60, len(bad))])
		}
	}
	body, status = `{"client_id":"`+id+`","redirect_uris":["https://software.example/cb"]}`, 404
	if _, err := d.Read(context.Background(), id); err == nil {
		t.Error("404")
	}
	for _, bad := range []string{"http://software.example/client.json", "https://software.example", "https://software.example/", "https://software.example:8443/c.json", "https://u@software.example/c.json", "ai_123"} {
		if DocumentID(bad) {
			t.Error(bad)
		}
	}
}

type redirectAll struct {
	to   string
	next http.RoundTripper
}

func (r redirectAll) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.URL.Host = strings.TrimPrefix(r.to, "https://")
	return r.next.RoundTrip(req)
}
