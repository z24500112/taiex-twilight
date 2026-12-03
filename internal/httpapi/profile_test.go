package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
)

func TestProfileEmailChangeLifecycle(t *testing.T) {
	app, srv, clock := newOTPTestServer(t)
	ctx := context.Background()
	c := newOTPTestClient()
	call := func(client *otpTestClient, method, path string, b any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, client, srv.URL, method, path, b)
		if status != want {
			t.Fatalf("%s %s: %d wanted %d: %v", method, path, status, want, out)
		}
		return out
	}
	const password = "AccountFixturePassword!"
	setup := call(c, "POST", "/auth/setup", map[string]any{"username": "profile_admin", "password": password}, 202)
	secret := setup["secret"].(string)
	nextOTP := func() string {
		clock.Add(30)
		code, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
		return code
	}
	enrolled := call(c, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": nextOTP()}, 200)
	uid := int64(enrolled["user"].(map[string]any)["id"].(float64))
	var messages []mailer.Message
	app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		messages = append(messages, m)
		return nil
	}
	call(c, "PUT", "/admin/mail-settings", map[string]any{"enabled": true, "from_email": "sender@example.com", "token": "fixture-token"}, 200)
	call(c, "PUT", "/auth/profile", map[string]any{"display_name": "  我的研究 <&>  "}, 200)
	me := call(c, "GET", "/auth/me", nil, 200)["user"].(map[string]any)
	if me["display_name"] != "我的研究 <&>" || me["created_at"] == nil {
		t.Fatal("profile or joined date")
	}
	call(c, "PUT", "/auth/profile", map[string]any{"display_name": strings.Repeat("字", 51)}, 400)
	call(c, "PUT", "/auth/profile", map[string]any{"display_name": "name", "role": "member"}, 400)
	csrf := c.csrf
	c.csrf = "wrong"
	call(c, "PUT", "/auth/profile", map[string]any{"display_name": "name"}, 403)
	c.csrf = csrf
	start := func(email string) map[string]any {
		return call(c, "POST", "/auth/email-change", map[string]any{"email": email, "password": password, "code": nextOTP()}, 202)
	}
	codeFromMail := func() string { return regexp.MustCompile(`[0-9]{6}`).FindString(messages[len(messages)-1].Text) }
	age := func() {
		_, e := app.S.DB.Exec(ctx, `UPDATE email_changes SET created_at=now()-interval '61 seconds' WHERE user_id=$1`, uid)
		if e != nil {
			t.Fatal(e)
		}
	}
	first := start("New@Example.com")
	firstCode := codeFromMail()
	if strings.Contains(fmt.Sprint(first), firstCode) {
		t.Fatal("code leaked")
	}
	if call(c, "GET", "/auth/me", nil, 200)["user"].(map[string]any)["email"] != nil {
		t.Fatal("unverified address replaced original")
	}
	call(c, "POST", "/auth/email-change/resend", nil, 429)
	for range 5 {
		call(c, "POST", "/auth/email-change/verify", map[string]any{"code": "bad"}, 400)
	}
	call(c, "POST", "/auth/email-change/verify", map[string]any{"code": firstCode}, 429)
	age()
	call(c, "POST", "/auth/email-change/resend", nil, 202)
	code := codeFromMail()
	if code != firstCode {
		call(c, "POST", "/auth/email-change/verify", map[string]any{"code": firstCode}, 400)
	}
	// A second login can read its own profile, but cannot consume this session's challenge.
	other := newOTPTestClient()
	call(other, "POST", "/auth/login", map[string]any{"username": "profile_admin", "password": password}, 202)
	call(other, "POST", "/auth/otp/verify", map[string]any{"code": nextOTP()}, 200)
	if call(other, "GET", "/auth/email-change", nil, 200)["challenge"] != nil {
		t.Fatal("session isolation")
	}
	call(other, "POST", "/auth/email-change/verify", map[string]any{"code": code}, 409)
	var expiry time.Time
	app.S.DB.QueryRow(ctx, `SELECT min(expires_at) FROM sessions WHERE user_id=$1`, uid).Scan(&expiry)
	beforeCSRF := c.csrf
	verified := call(c, "POST", "/auth/email-change/verify", map[string]any{"code": code}, 200)
	if c.csrf == beforeCSRF || verified["user"].(map[string]any)["email"] != "new@example.com" {
		t.Fatal("identity rotation")
	}
	var afterExpiry time.Time
	var count int
	app.S.DB.QueryRow(ctx, `SELECT count(*),min(expires_at) FROM sessions WHERE user_id=$1`, uid).Scan(&count, &afterExpiry)
	if count != 1 || !afterExpiry.Equal(expiry) {
		t.Fatal("session expiry extended or sessions retained")
	}
	call(other, "GET", "/auth/me", nil, 401)
	call(c, "POST", "/auth/email-change/verify", map[string]any{"code": code}, 409)
	call(c, "POST", "/auth/email-change", map[string]any{"email": "new@example.com", "password": password, "code": nextOTP()}, 409)
	// Uniqueness is checked again on confirmation, not just issuance.
	age()
	start("conflict@example.com")
	conflictCode := codeFromMail()
	if _, e := app.S.DB.Exec(ctx, `INSERT INTO users(username,display_name,password_hash,email) VALUES('other_account','其他會員','fixture','conflict@example.com')`); e != nil {
		t.Fatal(e)
	}
	call(c, "POST", "/auth/email-change/verify", map[string]any{"code": conflictCode}, 409)
	call(c, "DELETE", "/auth/email-change", nil, 200)
	age()
	start("expired@example.com")
	app.S.DB.Exec(ctx, `UPDATE email_changes SET expires_at=now()-interval '1 second' WHERE used_at IS NULL AND user_id=$1`, uid)
	call(c, "POST", "/auth/email-change/verify", map[string]any{"code": codeFromMail()}, 400)
	// Failed submissions still count toward the durable hourly budget.
	age()
	app.MailSender = func(context.Context, mailer.Config, mailer.Message) error {
		return fmt.Errorf("private-provider-details")
	}
	failed := call(c, "POST", "/auth/email-change/resend", nil, 202)
	if failed["challenge"].(map[string]any)["delivery_state"] != "failed" || strings.Contains(fmt.Sprint(failed), "private-provider-details") {
		t.Fatal("delivery failure state or secret leak")
	}
	age()
	call(c, "POST", "/auth/email-change", map[string]any{"email": "sixth@example.com", "password": password, "code": nextOTP()}, 429)
	// Credential mutation invalidates pending verification and all sessions.
	call(c, "POST", "/auth/password", map[string]any{"current_password": password, "new_password": "ChangedFixturePassword!"}, 200)
	app.S.DB.QueryRow(ctx, `SELECT count(*) FROM email_changes WHERE user_id=$1 AND used_at IS NULL`, uid).Scan(&count)
	if count != 0 {
		t.Fatal("challenge survived password change")
	}
	call(c, "GET", "/auth/me", nil, 401)
}

func TestEmailChangeConcurrentConsumeAndMemberPermissions(t *testing.T) {
	app, srv, clock := newOTPTestServer(t)
	ctx := context.Background()
	c := newOTPTestClient()
	_, setup := otpHTTP(t, c, srv.URL, "POST", "/auth/setup", map[string]any{"username": "race_member", "password": "ConcurrentPassword!"})
	secret := setup["secret"].(string)
	next := func() string {
		clock.Add(30)
		code, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
		return code
	}
	_, out := otpHTTP(t, c, srv.URL, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": next()})
	uid := int64(out["user"].(map[string]any)["id"].(float64))
	encrypted, _ := app.Vault.EncryptFor("fixture", mailPurpose)
	app.S.DB.Exec(ctx, `UPDATE mail_settings SET enabled=true,from_email='sender@example.com',token_encrypted=$1`, encrypted)
	app.S.DB.Exec(ctx, `UPDATE users SET role='member',email='old@example.com',email_verified_at=now() WHERE id=$1`, uid)
	var code string
	app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		code = regexp.MustCompile(`[0-9]{6}`).FindString(m.Text)
		return nil
	}
	for _, path := range []string{"/admin/mail-settings", "/admin/mail-settings/preview?template=email_change"} {
		if st, _ := otpHTTP(t, c, srv.URL, "GET", path, nil); st != 403 {
			t.Fatal("member admin access")
		}
	}
	st, _ := otpHTTP(t, c, srv.URL, "POST", "/auth/email-change", map[string]any{"email": "changed@example.com", "password": "ConcurrentPassword!", "code": next()})
	if st != 202 {
		t.Fatal("member cannot change own email")
	}
	// Independent jars retain the original cookie even after one request rotates it.
	base, _ := url.Parse(srv.URL)
	clients := []*otpTestClient{}
	for range 2 {
		jar, _ := cookiejar.New(nil)
		jar.SetCookies(base, c.client.Jar.Cookies(base))
		clients = append(clients, &otpTestClient{client: &http.Client{Jar: jar}, csrf: c.csrf})
	}
	var wg sync.WaitGroup
	results := make(chan int, 2)
	for _, client := range clients {
		wg.Add(1)
		go func(client *otpTestClient) {
			defer wg.Done()
			st, _ := otpHTTP(t, client, srv.URL, "POST", "/auth/email-change/verify", map[string]any{"code": code})
			results <- st
		}(client)
	}
	wg.Wait()
	close(results)
	success := 0
	for st := range results {
		if st == 200 {
			success++
		} else if st != 401 && st != 409 {
			t.Fatalf("unexpected race status %d", st)
		}
	}
	if success != 1 {
		t.Fatal("parallel verification consumed twice")
	}
}
