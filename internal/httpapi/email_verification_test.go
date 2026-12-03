package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
	"twstock/internal/mailer"
	"twstock/internal/security"
)

func TestEmailVerificationAndAliasLogin(t *testing.T) {
	app, srv, _ := newOTPTestServer(t)
	ctx := context.Background()
	admin := newOTPTestClient()
	member := newOTPTestClient()
	status, initial := otpHTTP(t, admin, srv.URL, "POST", "/auth/setup", map[string]any{"username": "mail_admin", "password": "AdminPasswordForEmail!"})
	if status != 202 {
		t.Fatal("setup")
	}
	status, out := completeTestOTP(t, app, admin.client, srv.URL, initial)
	if status != 200 {
		t.Fatal("admin OTP")
	}
	admin.csrf = out["csrf"].(string)
	var mu sync.Mutex
	var messages []mailer.Message
	failSend := false
	app.MailSender = func(_ context.Context, c mailer.Config, m mailer.Message) error {
		mu.Lock()
		defer mu.Unlock()
		if c.Token != "fixture-only-token" || c.FromEmail != "sender@example.com" {
			return errors.New("configuration mismatch")
		}
		if failSend {
			return errors.New("provider-secret-must-not-leak")
		}
		messages = append(messages, m)
		return nil
	}
	call := func(c *otpTestClient, method, path string, b any, want int) map[string]any {
		t.Helper()
		got, r := otpHTTP(t, c, srv.URL, method, path, b)
		if got != want {
			t.Fatalf("%s %s: %d wanted %d", method, path, got, want)
		}
		return r
	}
	cfg := map[string]any{"enabled": true, "from_email": "sender@example.com", "from_name": "暮盤", "token": "fixture-only-token"}
	call(admin, "PUT", "/admin/mail-settings", cfg, 200)
	view := call(admin, "GET", "/admin/mail-settings", nil, 200)
	if strings.Contains(fmt.Sprint(view), "fixture-only-token") {
		t.Fatal("SMTP secret leaked")
	}
	var encrypted string
	app.S.DB.QueryRow(ctx, `SELECT token_encrypted FROM mail_settings`).Scan(&encrypted)
	if encrypted == "" || encrypted == "fixture-only-token" {
		t.Fatal("SMTP token not encrypted")
	}
	if _, err := app.Vault.DecryptFor(encrypted, "finmind:v1"); err == nil {
		t.Fatal("SMTP purpose not isolated")
	}
	call(admin, "POST", "/admin/mail-settings/test", map[string]any{"to": "recipient@example.com"}, 200)
	registration := map[string]any{"username": "email_person", "display_name": "研究會員", "email": "Person@EXAMPLE.COM", "password": "MemberPasswordForEmail!", "confirm_password": "MemberPasswordForEmail!"}
	registered := call(member, "POST", "/auth/register", registration, 201)
	if registered["step"] != "email_verification_required" || registered["delivery_status"] != "sent" {
		t.Fatal("registration did not enter email step")
	}
	code := regexp.MustCompile(`[0-9]{6}`).FindString(messages[len(messages)-1].Text)
	if len(code) != 6 {
		t.Fatal("verification mail missing code")
	}
	if strings.Contains(fmt.Sprint(registered), code) {
		t.Fatal("verification code leaked via API")
	}
	var uid int64
	app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='email_person'`).Scan(&uid)
	path := fmt.Sprintf("/admin/users/%d", uid)
	call(admin, "PUT", path, map[string]any{"role": "member", "status": "active", "reason": "approval before verification"}, 409)
	call(member, "GET", "/overview", nil, 401)
	call(member, "POST", "/auth/otp/verify", map[string]any{"code": code}, 401)
	call(member, "POST", "/auth/email/resend", nil, 429)
	duplicate := map[string]any{"username": "other_person", "display_name": "會員", "email": "person@example.com", "password": "MemberPasswordForEmail!", "confirm_password": "MemberPasswordForEmail!"}
	call(newOTPTestClient(), "POST", "/auth/register", duplicate, 409)
	savedCSRF := member.csrf
	member.csrf = "bad"
	call(member, "POST", "/auth/email/verify", map[string]any{"code": code}, 403)
	member.csrf = savedCSRF
	call(member, "POST", "/auth/email/verify", map[string]any{"code": "bad"}, 400)
	// Concurrent copies share a cookie and CSRF, but only one may consume the code.
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := &otpTestClient{client: member.client, csrf: savedCSRF}
			st, _ := otpHTTP(t, c, srv.URL, "POST", "/auth/email/verify", map[string]any{"code": code})
			statuses <- st
		}()
	}
	wg.Wait()
	close(statuses)
	successes := 0
	for st := range statuses {
		if st == 200 {
			successes++
		} else if st != 401 && st != 409 {
			t.Fatalf("replay status %d", st)
		}
	}
	if successes != 1 {
		t.Fatal("verification replay")
	}
	call(member, "GET", "/overview", nil, 401)
	login := map[string]any{"username": "  PERSON@example.COM  ", "password": "MemberPasswordForEmail!"}
	call(member, "POST", "/auth/login", login, 403) // verified still requires approval
	call(admin, "PUT", path, map[string]any{"role": "member", "status": "active", "reason": "approved verified email"}, 200)
	ch := call(member, "POST", "/auth/login", login, 202)
	if ch["step"] != "enrollment_required" {
		t.Fatalf("email login step %v", ch["step"])
	}
	st, authenticated := completeTestOTP(t, app, member.client, srv.URL, ch)
	if st != 200 {
		t.Fatal("email login OTP completion")
	}
	member.csrf = authenticated["csrf"].(string)
	if authenticated["user"].(map[string]any)["email_verified_at"] == nil {
		t.Fatal("verified state omitted")
	}
	call(member, "GET", "/admin/mail-settings", nil, 403)
	call(member, "PUT", "/admin/mail-settings", cfg, 403)
	call(member, "POST", "/auth/logout", nil, 200)
	// Username and email resolve to the same identity and rate-limit bucket.
	for i := 0; i < 12; i++ {
		identifier := "email_person"
		if i%2 == 1 {
			identifier = "person@example.com"
		}
		st, _ := otpHTTP(t, member, srv.URL, "POST", "/auth/login", map[string]any{"username": identifier, "password": "incorrect"})
		if i >= 10 && st != 429 {
			t.Fatal("alias bypassed rate limit")
		}
	}
	mu.Lock()
	failSend = true
	mu.Unlock()
	failed := call(admin, "POST", "/admin/mail-settings/test", map[string]any{"to": "recipient@example.com"}, 502)
	if strings.Contains(fmt.Sprint(failed), "provider-secret") {
		t.Fatal("provider error leaked")
	}
}

func TestEmailChallengeExpiryResendAndLockout(t *testing.T) {
	app, srv, _ := newOTPTestServer(t)
	ctx := context.Background()
	client := newOTPTestClient()
	otpHTTP(t, client, srv.URL, "POST", "/auth/setup", map[string]any{"username": "email_expiry_admin", "password": "AdminPasswordForEmail!"})
	client = newOTPTestClient()
	st, r := otpHTTP(t, client, srv.URL, "POST", "/auth/register", map[string]any{"username": "email_waiting", "display_name": "待驗證", "email": "waiting@example.com", "password": "WaitingPasswordForEmail!", "confirm_password": "WaitingPasswordForEmail!"})
	if st != 201 || r["delivery_status"] != "not_configured" {
		t.Fatal("unconfigured SMTP state")
	}
	var uid int64
	app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='email_waiting'`).Scan(&uid)
	for range 5 {
		st, _ = otpHTTP(t, client, srv.URL, "POST", "/auth/email/verify", map[string]any{"code": "invalid"})
		if st != 400 {
			t.Fatal("wrong code attempt")
		}
	}
	st, _ = otpHTTP(t, client, srv.URL, "POST", "/auth/email/verify", map[string]any{"code": "invalid"})
	if st != 429 {
		t.Fatal("five attempt limit")
	}
	app.S.DB.Exec(ctx, `UPDATE email_challenges SET created_at=now()-interval '2 minutes' WHERE user_id=$1`, uid)
	st, r = otpHTTP(t, client, srv.URL, "POST", "/auth/email/resend", nil)
	if st != 202 {
		t.Fatal("resend after cooldown")
	}
	var valid int
	app.S.DB.QueryRow(ctx, `SELECT count(*) FROM email_challenges WHERE user_id=$1 AND used_at IS NULL`, uid).Scan(&valid)
	if valid != 1 {
		t.Fatal("older code remained active")
	}
	app.S.DB.Exec(ctx, `UPDATE email_challenges SET expires_at=now()-interval '1 second' WHERE user_id=$1`, uid)
	st, _ = otpHTTP(t, client, srv.URL, "GET", "/auth/email/status", nil)
	if st != 401 {
		t.Fatal("expired challenge accepted")
	}
	// A password/status revision invalidates a currently otherwise valid challenge.
	app.S.DB.Exec(ctx, `UPDATE email_challenges SET expires_at=now()+interval '1 minute',created_at=now()-interval '2 minutes' WHERE user_id=$1`, uid)
	app.S.DB.Exec(ctx, `UPDATE users SET auth_version=auth_version+1 WHERE id=$1`, uid)
	st, _ = otpHTTP(t, client, srv.URL, "POST", "/auth/email/verify", map[string]any{"code": "000000"})
	if st != 401 {
		t.Fatal("credential revision not honored")
	}
	var verified bool
	app.S.DB.QueryRow(ctx, `SELECT email_verified_at IS NOT NULL FROM users WHERE id=$1`, uid).Scan(&verified)
	if verified {
		t.Fatal("unverified user promoted")
	}
}

func TestEmailVerificationLeadingZero(t *testing.T) {
	app, srv, _ := newOTPTestServer(t)
	ctx := context.Background()
	client := newOTPTestClient()
	otpHTTP(t, client, srv.URL, "POST", "/auth/setup", map[string]any{"username": "zero_admin", "password": "AdminPasswordForEmail!"})
	client = newOTPTestClient()
	otpHTTP(t, client, srv.URL, "POST", "/auth/register", map[string]any{"username": "zero_member", "display_name": "零字首", "email": "zero@example.com", "password": "WaitingPasswordForEmail!", "confirm_password": "WaitingPasswordForEmail!"})
	raw := ""
	reqURL := srv.URL
	// Read only this synthetic fixture's challenge cookie; no production credentials.
	req, _ := http.NewRequest("GET", reqURL, nil)
	for _, cookie := range client.client.Jar.Cookies(req.URL) {
		if cookie.Name == emailCookie {
			raw = cookie.Value
		}
	}
	if raw == "" {
		t.Fatal("challenge missing")
	}
	app.S.DB.Exec(ctx, `UPDATE email_challenges SET code_hash=$1 WHERE token_hash=$2`, security.Hash(raw+":000042"), security.Hash(raw))
	st, _ := otpHTTP(t, client, srv.URL, "POST", "/auth/email/verify", map[string]any{"code": "000042"})
	if st != 200 {
		t.Fatal("leading zero dropped")
	}
}
