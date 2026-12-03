package httpapi

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
)

type recoveryFixture struct {
	app      *Server
	srv      *httptest.Server
	client   *otpTestClient
	uid      int64
	messages []mailer.Message
	secret   string
}

func recoverySetup(t *testing.T) *recoveryFixture {
	t.Helper()
	app, srv, clock := newOTPTestServer(t)
	c := newOTPTestClient()
	status, initial := otpHTTP(t, c, srv.URL, "POST", "/auth/setup", map[string]any{"username": "recovery_admin", "password": "OriginalPassword!123"})
	if status != 202 {
		t.Fatal(initial)
	}
	secret := initial["secret"].(string)
	clock.Add(30)
	code, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
	status, initial = otpHTTP(t, c, srv.URL, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": code})
	if status != 200 {
		t.Fatal(initial)
	}
	f := &recoveryFixture{app: app, srv: srv, client: c, uid: int64(initial["user"].(map[string]any)["id"].(float64)), secret: secret}
	f.sql(t, `UPDATE users SET email='recovery@example.com',email_verified_at=now() WHERE id=$1`, f.uid)
	encrypted, err := app.Vault.EncryptFor("fixture-secret", mailPurpose)
	if err != nil {
		t.Fatal(err)
	}
	f.sql(t, `UPDATE mail_settings SET enabled=true,from_email='sender@example.com',token_encrypted=$1 WHERE id=1`, encrypted)
	app.PublicOrigin = "https://stock.z24500112.tw"
	app.AdditionalOrigins = []string{srv.URL}
	app.WebDir = t.TempDir()
	if err = os.WriteFile(filepath.Join(app.WebDir, "index.html"), []byte("reset form"), 0600); err != nil {
		t.Fatal(err)
	}
	app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		f.messages = append(f.messages, m)
		return nil
	}
	return f
}
func (f *recoveryFixture) sql(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := f.app.S.DB.Exec(context.Background(), q, args...); err != nil {
		t.Fatal(err)
	}
}
func (f *recoveryFixture) count(t *testing.T, q string, args ...any) int {
	t.Helper()
	var n int
	if err := f.app.S.DB.QueryRow(context.Background(), q, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
func (f *recoveryFixture) request(t *testing.T, id string) map[string]any {
	t.Helper()
	status, out := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/forgot-password", map[string]any{"identifier": id})
	if status != 202 {
		t.Fatalf("request %d %v", status, out)
	}
	return out
}
func (f *recoveryFixture) work(t *testing.T) {
	t.Helper()
	worked, err := f.app.ProcessAccountMail(context.Background())
	if err != nil || !worked {
		t.Fatalf("worker %v %v", worked, err)
	}
}
func (f *recoveryFixture) token(t *testing.T) string {
	t.Helper()
	m := regexp.MustCompile(`#reset-password=([A-Za-z0-9_-]+)`).FindStringSubmatch(f.messages[len(f.messages)-1].Text)
	if len(m) != 2 {
		t.Fatal("missing mail link")
	}
	return m[1]
}
func resetBody(token string) map[string]any {
	return map[string]any{"token": token, "password": "ChangedPassword!123", "confirm_password": "ChangedPassword!123"}
}

func TestSelfServicePasswordRecovery(t *testing.T) {
	f := recoverySetup(t)
	unknown := f.request(t, "nobody@example.com")
	known := f.request(t, "RECOVERY_ADMIN")
	alias := f.request(t, "Recovery@Example.com")
	if !reflect.DeepEqual(unknown, known) || !reflect.DeepEqual(known, alias) || len(known) != 2 {
		t.Fatal("account enumeration")
	}
	if f.count(t, `SELECT count(*) FROM account_mail_queue`) != 1 {
		t.Fatal("aliases bypassed cooldown")
	}
	f.work(t)
	token := f.token(t)
	if len(token) < 43 || !strings.Contains(f.messages[0].Text, "https://stock.z24500112.tw/") {
		t.Fatal("token or canonical domain")
	}
	var queueJSON string
	f.app.S.DB.QueryRow(context.Background(), `SELECT to_jsonb(q)::text FROM account_mail_queue q LIMIT 1`).Scan(&queueJSON)
	if strings.Contains(queueJSON, token) {
		t.Fatal("raw token persisted")
	}
	res, err := http.Get(f.srv.URL + "/#reset-password=" + token)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if f.count(t, `SELECT count(*) FROM password_resets WHERE used_at IS NULL`) != 1 {
		t.Fatal("preview consumed token")
	}
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(token))
			statuses <- status
		}()
	}
	wg.Wait()
	close(statuses)
	counts := map[int]int{}
	for st := range statuses {
		counts[st]++
	}
	if counts[200] != 1 || counts[400] != 1 {
		t.Fatalf("replay: %v", counts)
	}
	if f.count(t, `SELECT count(*) FROM sessions WHERE user_id=$1`, f.uid) != 0 {
		t.Fatal("sessions not revoked")
	}
	if f.count(t, `SELECT count(*) FROM users WHERE id=$1 AND otp_status='enabled' AND otp_secret<>''`, f.uid) != 1 {
		t.Fatal("OTP removed")
	}
	status, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/auth/me", nil)
	if status != 401 {
		t.Fatal("old session survived")
	}
	status, out := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/login", map[string]any{"username": "recovery_admin", "password": "ChangedPassword!123"})
	if status != 202 || out["step"] == "authenticated" {
		t.Fatalf("OTP bypass: %d %v", status, out)
	}
	f.work(t)
	if !strings.Contains(f.messages[1].Subject, "密碼已更新") || strings.Contains(f.messages[1].Text, "#reset-password=") {
		t.Fatal("notification")
	}
}

func TestRecoveryEligibilityAndHourlyLimit(t *testing.T) {
	f := recoverySetup(t)
	for _, state := range []string{"suspended", "rejected"} {
		f.sql(t, `UPDATE users SET status=$1 WHERE id=$2`, state, f.uid)
		f.request(t, "recovery_admin")
	}
	f.sql(t, `UPDATE users SET status='active',email_verified_at=NULL WHERE id=$1`, f.uid)
	f.request(t, "recovery_admin")
	if f.count(t, `SELECT count(*) FROM account_mail_queue`) != 0 {
		t.Fatal("ineligible account queued")
	}
	f.sql(t, `UPDATE users SET status='pending',email_verified_at=now() WHERE id=$1`, f.uid)
	f.request(t, "recovery_admin")
	f.work(t)
	token := f.token(t)
	status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(token))
	if status != 200 {
		t.Fatal("verified pending cannot reset")
	}
	status, _ = otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/login", map[string]any{"username": "recovery_admin", "password": "ChangedPassword!123"})
	if status != 403 {
		t.Fatal("reset approved pending member")
	}
	for range 4 {
		f.sql(t, `UPDATE account_mail_queue SET created_at=now()-interval '61 seconds' WHERE kind='password_reset'`)
		f.request(t, "recovery@example.com")
	}
	f.sql(t, `UPDATE account_mail_queue SET created_at=now()-interval '61 seconds' WHERE kind='password_reset'`)
	f.request(t, "recovery@example.com")
	if f.count(t, `SELECT count(*) FROM account_mail_queue WHERE kind='password_reset'`) != 5 {
		t.Fatal("hourly cap")
	}
}

func TestRecoveryRetryRestartAndInvalidation(t *testing.T) {
	f := recoverySetup(t)
	f.request(t, "recovery_admin")
	f.app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		f.messages = append(f.messages, m)
		return errors.New("fixture delivery unavailable")
	}
	for attempt := 1; attempt <= 3; attempt++ {
		f.work(t)
		token := f.token(t)
		status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(token))
		if status != 400 {
			t.Fatal("failed delivery usable")
		}
		if f.count(t, `SELECT count(*) FROM account_mail_queue WHERE attempts=$1 AND error_code='send_failed'`, attempt) != 1 {
			t.Fatal("retry diagnostic")
		}
		if attempt < 3 {
			delay := 60
			if attempt == 2 {
				delay = 300
			}
			if f.count(t, `SELECT count(*) FROM account_mail_queue WHERE state='pending' AND next_attempt>now()+($1-5)*interval '1 second'`, delay) != 1 {
				t.Fatal("retry schedule")
			}
			f.sql(t, `UPDATE account_mail_queue SET next_attempt=now()-interval '1 second'`)
		}
	}
	if f.count(t, `SELECT count(*) FROM account_mail_queue WHERE state='failed'`) != 1 {
		t.Fatal("unbounded retries")
	}
	if worked, err := f.app.ProcessAccountMail(context.Background()); worked || err != nil {
		t.Fatal("terminal retry")
	}
	f.sql(t, `UPDATE account_mail_queue SET created_at=now()-interval '61 seconds'`)
	f.request(t, "recovery_admin")
	f.app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		f.messages = append(f.messages, m)
		return nil
	}
	f.work(t)
	old := f.token(t)
	f.sql(t, `UPDATE account_mail_queue SET state='sending',lease_until=now()-interval '1 second' WHERE state='sent'`)
	f.work(t)
	fresh := f.token(t)
	if old == fresh {
		t.Fatal("crash reused unrecoverable raw token")
	}
	status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(old))
	if status != 400 {
		t.Fatal("old attempt active")
	}
	f.sql(t, `UPDATE users SET auth_version=auth_version+1 WHERE id=$1`, f.uid)
	status, _ = otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(fresh))
	if status != 400 {
		t.Fatal("version mismatch accepted")
	}
	f.sql(t, `UPDATE account_mail_queue SET created_at=now()-interval '61 seconds'`)
	f.request(t, "recovery_admin")
	f.work(t)
	f.sql(t, `UPDATE password_resets SET expires_at=now()-interval '1 second' WHERE used_at IS NULL`)
	status, _ = otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(f.token(t)))
	if status != 400 {
		t.Fatal("expired token")
	}
}

func TestRecoveryChangedDuringSendAndAdminIsolation(t *testing.T) {
	f := recoverySetup(t)
	f.request(t, "recovery_admin")
	f.app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		f.messages = append(f.messages, m)
		f.sql(t, `UPDATE users SET auth_version=auth_version+1 WHERE id=$1`, f.uid)
		return nil
	}
	f.work(t)
	if f.count(t, `SELECT count(*) FROM account_mail_queue WHERE state='cancelled'`) != 1 {
		t.Fatal("stale delivery published")
	}
	status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "POST", "/auth/reset-password", resetBody(f.token(t)))
	if status != 400 {
		t.Fatal("stale mail token")
	}
	status, _ = otpHTTP(t, newOTPTestClient(), f.srv.URL, "GET", "/admin/mail-settings", nil)
	if status != 401 {
		t.Fatal("diagnostics public")
	}
}

func TestRecoveryAdminCanonicalAndAllAuthCookies(t *testing.T) {
	f := recoverySetup(t)
	f.request(t, "recovery_admin")
	status, out := otpHTTP(t, f.client, f.srv.URL, "POST", fmt.Sprintf("/admin/users/%d/reset-link", f.uid), map[string]any{"reason": "fixture assistance"})
	if status != 201 || !strings.HasPrefix(out["url"].(string), "https://stock.z24500112.tw/#reset-password=") {
		t.Fatalf("admin canonical link: %d", status)
	}
	if f.count(t, `SELECT count(*) FROM account_mail_queue WHERE state='cancelled'`) != 1 {
		t.Fatal("admin link did not cancel pending self-service mail")
	}
	for _, origin := range []string{"https://stock.z24500112.tw", f.srv.URL} {
		r := httptest.NewRequest("POST", origin+"/api/v1/auth/otp/verify", nil)
		w := httptest.NewRecorder()
		f.app.emailCookieSet(w, r, "fixture")
		f.app.otpTransaction(w, r, func(pgx.Tx) (otpResult, error) {
			return otpResult{session: "fixture", challenge: "fixture", expires: time.Now().Add(time.Hour)}, nil
		})
		cookies := w.Result().Cookies()
		if len(cookies) != 3 {
			t.Fatal("missing authentication cookies")
		}
		for _, c := range cookies {
			if c.Secure != strings.HasPrefix(origin, "https://") || !c.HttpOnly || c.Domain != "" || c.SameSite != http.SameSiteStrictMode {
				t.Fatalf("invalid cookie attributes: %s", c.Name)
			}
		}
	}
}
