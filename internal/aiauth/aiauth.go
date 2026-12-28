// Package aiauth holds the rules by which an AI assistant is let into a
// member's account (AI 連線; user, 2026-12-28): which software may ask, where a
// code may be sent back to, and what a member can allow it to do. It follows
// the MCP authorization specification of 2026-07-28 (OAuth 2.1).
package aiauth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

// What a member can allow, in the order the pages list them. ScopeAdmin is
// for administrators alone: the site's tasks and data, to look at only.
const (
	ScopeRead   = "read"
	ScopeRun    = "run"
	ScopeManage = "manage"
	ScopeAdmin  = "admin"
)

var Scopes = []string{ScopeRead, ScopeRun, ScopeManage, ScopeAdmin}

var scopeNames = map[string]string{ScopeRead: "查詢", ScopeRun: "建立、修改與執行", ScopeManage: "刪除與分享", ScopeAdmin: "查看管理狀態"}

// Labels are permissions as the pages name them.
func Labels(scopes []string) []string {
	out := []string{}
	for _, s := range Scopes {
		if slices.Contains(scopes, s) {
			out = append(out, scopeNames[s])
		}
	}
	return out
}

// Granted puts what a member ticked in order. 查詢 is part of every
// connection, and 管理狀態 only of an administrator's.
func Granted(ticked []string, admin bool) []string {
	out := []string{}
	for _, s := range Scopes {
		if s == ScopeRead || slices.Contains(ticked, s) && (s != ScopeAdmin || admin) {
			out = append(out, s)
		}
	}
	return out
}

// The software the pages know by name.
const (
	Claude      = "claude"
	ClaudeCode  = "claude-code"
	ChatGPT     = "chatgpt"
	Gemini      = "gemini"
	Antigravity = "antigravity"
	Grok        = "grok"
	Muse        = "muse"
	Local       = "local"
	Other       = "other"
)

var Names = map[string]string{Claude: "Claude", ClaudeCode: "Claude Code", ChatGPT: "ChatGPT", Gemini: "Gemini", Antigravity: "Antigravity", Grok: "Grok", Muse: "Muse", Local: "地端 AI", Other: "其他 AI"}

// Sites may be let in without an administrator's word: the services the
// member's guide names. Antigravity is Google's Gemini on the computer.
var Sites = map[string]string{"claude.ai": Claude, "claude.com": Claude, "chatgpt.com": ChatGPT, "grok.com": Grok, "antigravity.google": Antigravity, "antigravity.google.com": Antigravity,
	"oauth-redirect.googleusercontent.com": Gemini, "oauth-redirect-sandbox.googleusercontent.com": Gemini, "oauth-redirect-test.googleusercontent.com": Gemini}

// geminiApp is where the Gemini app takes a member back to. Google's relay
// serves whoever links accounts with a Google product, each under a name of
// their own after /r/ or /a/; those of an app that a member added to Gemini
// begin with this (developers' logs of November and December 2026). It
// registers all six at once: three hosts, two paths.
var geminiApp = regexp.MustCompile(`^/[ra]/user_bound_custom-mcp-[A-Za-z0-9._-]{1,200}$`)

// Site is the service of Sites that an address belongs to.
func Site(raw string) string {
	software := Sites[Host(raw)]
	if software == Gemini {
		if u, err := url.Parse(raw); err != nil || u.Scheme != "https" || u.Port() != "" || u.RawQuery != "" || !geminiApp.MatchString(u.EscapedPath()) {
			return ""
		}
	}
	return software
}

// KeepsRefresh: Google goes on using the refresh token it was first given and
// asks servers not to change it (developers.google.com/connected-apps/mcp/oauth,
// "Persistent Linking").
func KeepsRefresh(software string) bool { return software == Gemini }

// Client is a piece of software that asks to be let in.
type Client struct {
	ID           string
	Name         string
	RedirectURIs []string
	// Document: its id is the address of its own description.
	Document bool
}

// Software says which of the known ones a client is, by where it takes the
// member back to: its name is only what it says of itself.
func (c Client) Software() string {
	for _, raw := range c.RedirectURIs {
		if s := Site(raw); s != "" {
			return s
		}
	}
	if u, err := url.Parse(c.ID); c.Document && err == nil && Sites[u.Hostname()] == Claude && c.Loopback() {
		return ClaudeCode
	}
	name := strings.ToLower(c.Name)
	switch {
	case c.Loopback() && strings.Contains(name, "claude code"):
		return ClaudeCode
	case strings.Contains(name, "muse"):
		return Muse
	}
	return Other
}

// Loopback: it runs on the member's own computer.
func (c Client) Loopback() bool {
	return len(c.RedirectURIs) > 0 && !slices.ContainsFunc(c.RedirectURIs, func(raw string) bool { return !Loopback(raw) })
}

// Host is the site an address belongs to, in lower case.
func Host(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// Loopback is an address on the member's own computer.
func Loopback(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" {
		return false
	}
	h := u.Hostname()
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// CheckRedirect refuses an address a code must never go to: anything but
// https, or http on the member's own computer.
func CheckRedirect(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 2000 || u.Host == "" || u.User != nil || u.Fragment != "" || strings.Contains(raw, "#") || u.Opaque != "" {
		return errors.New("回傳網址格式不正確")
	}
	if u.Scheme != "https" && !Loopback(raw) {
		return errors.New("回傳網址必須是 https，或這台電腦自己的位址")
	}
	return nil
}

// RedirectAllowed is whether a client registered this address. It has to be
// the same to the letter, except the port of one on the member's own computer,
// which changes every time (RFC 8252 7.3).
func RedirectAllowed(registered []string, raw string) bool {
	if CheckRedirect(raw) != nil {
		return false
	}
	if slices.Contains(registered, raw) {
		return true
	}
	if !Loopback(raw) {
		return false
	}
	u, _ := url.Parse(raw)
	return slices.ContainsFunc(registered, func(known string) bool {
		k, err := url.Parse(known)
		return err == nil && Loopback(known) && k.Hostname() == u.Hostname() && k.Path == u.Path && k.RawQuery == u.RawQuery
	})
}

// Challenge is the S256 form of a PKCE verifier.
func Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// ValidChallenge has the form of one.
func ValidChallenge(challenge string) bool {
	b, err := base64.RawURLEncoding.DecodeString(challenge)
	return err == nil && len(b) == sha256.Size
}

// VerifierMatches is whether the software that fetches the tokens is the one
// that asked for the code.
func VerifierMatches(verifier, challenge string) bool {
	if len(verifier) < 43 || len(verifier) > 128 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(Challenge(verifier)), []byte(challenge)) == 1
}

// DocumentID is whether a client's id is the address of its description.
func DocumentID(id string) bool {
	u, err := url.Parse(id)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil && u.Port() == "" && len(u.Path) > 1 && u.Fragment == "" && len(id) <= 500
}

// maxDocument is more than a description needs.
const maxDocument = 64 << 10

// Documents reads the descriptions of clients. Only sites let in are asked,
// so that a client's id cannot make the server call anywhere else.
type Documents struct {
	// HTTP is replaced by tests.
	HTTP *http.Client
}

// NewDocuments reads them over the internet: no address of a private network
// is connected to and no redirection followed.
func NewDocuments() *Documents {
	dialer := &net.Dialer{Timeout: 4 * time.Second, Control: func(_, address string, _ syscall.RawConn) error {
		at, err := netip.ParseAddrPort(address)
		if err != nil || !at.Addr().Unmap().IsGlobalUnicast() || at.Addr().Unmap().IsPrivate() {
			return errors.New("not a public address")
		}
		return nil
	}}
	return &Documents{HTTP: &http.Client{Timeout: 6 * time.Second,
		Transport:     &http.Transport{DialContext: dialer.DialContext, TLSHandshakeTimeout: 4 * time.Second, MaxIdleConns: 4, IdleConnTimeout: 30 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// Read fetches the description a client's id is the address of.
func (d *Documents) Read(ctx context.Context, id string) (Client, error) {
	c := Client{ID: id, Document: true}
	if !DocumentID(id) {
		return c, errors.New("軟體代號不是有效的網址")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, id, nil)
	if err != nil {
		return c, err
	}
	req.Header.Set("Accept", "application/json")
	res, err := d.HTTP.Do(req)
	if err != nil {
		return c, fmt.Errorf("讀不到這個軟體的說明檔")
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxDocument+1))
	if err != nil || res.StatusCode != http.StatusOK || len(body) > maxDocument {
		return c, fmt.Errorf("讀不到這個軟體的說明檔")
	}
	var doc struct {
		ID           string   `json:"client_id"`
		Name         string   `json:"client_name"`
		RedirectURIs []string `json:"redirect_uris"`
	}
	if json.Unmarshal(body, &doc) != nil || doc.ID != id {
		return c, errors.New("這個軟體的說明檔內容不正確")
	}
	c.Name, c.RedirectURIs = doc.Name, doc.RedirectURIs
	return c, c.Check()
}

// Check says what is wrong with a client's own account of itself.
func (c *Client) Check() error {
	c.Name = strings.Join(strings.FieldsFunc(c.Name, func(r rune) bool { return r < ' ' || r == 0x7f }), " ")
	if c.Name = strings.TrimSpace(c.Name); c.Name == "" {
		c.Name = "未具名的 AI 軟體"
	}
	if r := []rune(c.Name); len(r) > 80 {
		c.Name = string(r[:80])
	}
	if len(c.RedirectURIs) == 0 || len(c.RedirectURIs) > 20 {
		return errors.New("沒有回傳網址，或數量太多")
	}
	for _, raw := range c.RedirectURIs {
		if err := CheckRedirect(raw); err != nil {
			return err
		}
	}
	return nil
}
