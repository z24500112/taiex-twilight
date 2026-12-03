package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"twstock/internal/security"
	"twstock/internal/store"
)

type otpTestClient struct {
	client *http.Client
	csrf   string
}

func newOTPTestClient() *otpTestClient {
	jar, _ := cookiejar.New(nil)
	return &otpTestClient{client: &http.Client{Jar: jar}}
}
func otpHTTP(t *testing.T, c *otpTestClient, base, method, path string, body any) (int, map[string]any) {
	t.Helper()
	encoded, _ := json.Marshal(body)
	r, _ := http.NewRequest(method, base+"/api/v1"+path, bytes.NewReader(encoded))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-CSRF-Token", c.csrf)
	resp, e := c.client.Do(r)
	if e != nil {
		t.Fatal(e)
	}
	defer resp.Body.Close()
	var out map[string]any
	if e = json.NewDecoder(resp.Body).Decode(&out); e != nil {
		t.Fatal(e)
	}
	if csrf, ok := out["csrf"].(string); ok {
		c.csrf = csrf
	}
	return resp.StatusCode, out
}

// Existing workflow tests still traverse the real mandatory second factor.
func completeTestOTP(t *testing.T, app *Server, client *http.Client, base string, initial map[string]any) (int, map[string]any) {
	t.Helper()
	cookieURL, _ := url.Parse(base)
	var hash string
	for _, c := range client.Jar.Cookies(cookieURL) {
		if c.Name == otpCookie {
			hash = security.Hash(c.Value)
		}
	}
	var uid int64
	var encrypted string
	var last int64
	if e := app.S.DB.QueryRow(context.Background(), `SELECT u.id,u.otp_secret,u.otp_last_step FROM users u JOIN otp_challenges c ON c.user_id=u.id WHERE c.token_hash=$1`, hash).Scan(&uid, &encrypted, &last); e != nil {
		t.Fatal(e)
	}
	secret, _ := initial["secret"].(string)
	route := "/auth/otp/enroll/confirm"
	if secret == "" {
		var e error
		secret, e = app.Vault.DecryptFor(encrypted, otpPurpose(uid))
		if e != nil {
			t.Fatal(e)
		}
		route = "/auth/otp/verify"
	}
	at := time.Now()
	if at.Unix()/30 <= last {
		at = time.Unix((last+1)*30, 0)
	}
	app.OTPNow = func() time.Time { return at }
	code, _ := security.TOTP(secret, at)
	c := &otpTestClient{client: client, csrf: initial["csrf"].(string)}
	return otpHTTP(t, c, base, "POST", route, map[string]any{"code": code})
}
func newOTPTestServer(t *testing.T) (*Server, *httptest.Server, *atomic.Int64) {
	t.Helper()
	database := os.Getenv("TEST_DATABASE_URL")
	if database == "" {
		t.Skip("PostgreSQL integration required")
	}
	ctx := context.Background()
	pool, e := pgxpool.New(ctx, database)
	if e != nil {
		t.Fatal(e)
	}
	schema := fmt.Sprintf("otp_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, e = pool.Exec(ctx, "CREATE SCHEMA "+quoted); e != nil {
		t.Fatal(e)
	}
	u, _ := url.Parse(database)
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	st, e := store.Open(ctx, u.String())
	if e != nil {
		t.Fatal(e)
	}
	vault, e := security.OpenVault(filepath.Join(t.TempDir(), "key"))
	if e != nil {
		t.Fatal(e)
	}
	clock := &atomic.Int64{}
	clock.Store(time.Now().Unix())
	app := &Server{S: st, Vault: vault, OTPNow: func() time.Time { return time.Unix(clock.Load(), 0) }}
	srv := httptest.NewServer(app.Handler())
	t.Cleanup(func() { srv.Close(); st.DB.Close(); pool.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); pool.Close() })
	return app, srv, clock
}
func TestOTPLifecycleAndIsolation(t *testing.T) {
	app, srv, clock := newOTPTestServer(t)
	ctx := context.Background()
	admin, member, anon := newOTPTestClient(), newOTPTestClient(), newOTPTestClient()
	request := func(c *otpTestClient, method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, c, srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: status %d want %d; %v", method, path, status, want, out["error"])
		}
		return out
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, e := app.S.DB.Exec(ctx, q, args...); e != nil {
			t.Fatal(e)
		}
	}
	otp := func(secret string) string {
		clock.Add(30)
		v, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
		return v
	}
	aPassword := "test-administrator-password"
	mPassword := "test-member-password"
	a := request(admin, "POST", "/auth/setup", map[string]any{"username": "admin", "password": aPassword}, 202)
	aSecret := a["secret"].(string)
	request(admin, "GET", "/auth/me", nil, 401)
	request(admin, "GET", "/admin/users", nil, 401)
	request(admin, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": "bad"}, 400)
	a = request(admin, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(aSecret)}, 200)
	aID := int64(a["user"].(map[string]any)["id"].(float64))
	if len(a["recovery_codes"].([]any)) != 10 {
		t.Fatal("backup count")
	}
	request(admin, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(aSecret)}, 401)
	reg := map[string]any{"username": "member", "display_name": "會員", "email": "member@example.com", "password": mPassword, "confirm_password": mPassword}
	request(anon, "POST", "/auth/register", reg, 201)
	// Email lifecycle is covered separately; this fixture starts after verification.
	if _, err := app.S.DB.Exec(ctx, `UPDATE users SET email_verified_at=now() WHERE username=$1`, "member"); err != nil {
		t.Fatal(err)
	}
	login := map[string]any{"username": "member", "password": mPassword}
	request(member, "POST", "/auth/login", login, 403)
	var mID int64
	app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='member'`).Scan(&mID)
	path := fmt.Sprintf("/admin/users/%d", mID)
	request(admin, "PUT", path, map[string]any{"role": "member", "status": "active", "reason": "test approval"}, 200)
	m := request(member, "POST", "/auth/login", login, 202)
	mSecret := m["secret"].(string)
	if m["step"] != "enrollment_required" {
		t.Fatal("enrollment required")
	}
	request(member, "GET", "/overview", nil, 401)
	savedCSRF := member.csrf
	member.csrf = "wrong"
	request(member, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(mSecret)}, 403)
	member.csrf = savedCSRF
	m = request(member, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(mSecret)}, 200)
	backup := m["recovery_codes"].([]any)[0].(string)
	request(member, "GET", "/auth/me", nil, 200)
	request(member, "GET", "/admin/users", nil, 403)
	request(member, "POST", path+"/otp-reset-link", map[string]any{"reason": "denied", "password": mPassword, "code": otp(mSecret)}, 403)
	var stored string
	app.S.DB.QueryRow(ctx, `SELECT otp_secret FROM users WHERE id=$1`, mID).Scan(&stored)
	if strings.Contains(stored, mSecret) {
		t.Fatal("plaintext secret")
	}
	// Two password challenges using the same time step: only one can mint a session.
	c1, c2 := newOTPTestClient(), newOTPTestClient()
	for _, c := range []*otpTestClient{c1, c2} {
		v := request(c, "POST", "/auth/login", login, 202)
		if _, ok := v["secret"]; ok {
			t.Fatal("bound secret exposed")
		}
	}
	code := otp(mSecret)
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	for _, c := range []*otpTestClient{c1, c2} {
		wg.Add(1)
		go func(c *otpTestClient) {
			defer wg.Done()
			status, _ := otpHTTP(t, c, srv.URL, "POST", "/auth/otp/verify", map[string]any{"code": code})
			statuses <- status
		}(c)
	}
	wg.Wait()
	close(statuses)
	passed := 0
	for status := range statuses {
		if status == 200 {
			passed++
		} else if status != 400 {
			t.Fatalf("parallel status %d", status)
		}
	}
	if passed != 1 {
		t.Fatal("parallel replay")
	}
	// Recovery consumes the code, grants no research permission, then replaces all factors/sessions.
	recovered := newOTPTestClient()
	request(recovered, "POST", "/auth/login", login, 202)
	m = request(recovered, "POST", "/auth/otp/recover", map[string]any{"code": backup}, 202)
	newSecret := m["secret"].(string)
	request(recovered, "GET", "/overview", nil, 401)
	retry := newOTPTestClient()
	request(retry, "POST", "/auth/login", login, 202)
	request(retry, "POST", "/auth/otp/recover", map[string]any{"code": backup}, 400)
	m = request(recovered, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(newSecret)}, 200)
	mSecret = newSecret
	request(member, "GET", "/auth/me", nil, 401)
	member = recovered
	// Renewal requires both factors and discards all previous backup hashes.
	oldBackup := m["recovery_codes"].([]any)[0].(string)
	renew := request(member, "POST", "/auth/otp/recovery-codes", map[string]any{"password": mPassword, "code": otp(mSecret)}, 200)
	if len(renew["recovery_codes"].([]any)) != 10 {
		t.Fatal("renewal")
	}
	var remaining int
	app.S.DB.QueryRow(ctx, `SELECT count(*) FROM otp_recovery_codes WHERE user_id=$1 AND code_hash=$2`, mID, security.RecoveryHash(oldBackup)).Scan(&remaining)
	if remaining != 0 {
		t.Fatal("old backup remained")
	}
	// Voluntary replacement preserves current factor until confirmation.
	rep := request(member, "POST", "/auth/otp/replace", map[string]any{"password": mPassword, "code": otp(mSecret)}, 202)
	replaceSecret := rep["secret"].(string)
	request(member, "GET", "/auth/me", nil, 200)
	member.csrf = rep["csrf"].(string)
	request(member, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(replaceSecret)}, 200)
	mSecret = replaceSecret
	// Password reset does not reset OTP, and revokes outstanding challenges.
	pending := newOTPTestClient()
	request(pending, "POST", "/auth/login", login, 202)
	pr := request(admin, "POST", path+"/reset-link", map[string]any{"reason": "password only"}, 201)
	pu, _ := url.Parse(pr["url"].(string))
	pt := strings.TrimPrefix(pu.Fragment, "reset-password=")
	mPassword = "test-new-member-password"
	request(anon, "POST", "/auth/reset-password", map[string]any{"token": pt, "password": mPassword, "confirm_password": mPassword}, 200)
	request(pending, "POST", "/auth/otp/verify", map[string]any{"code": otp(mSecret)}, 401)
	login["password"] = mPassword
	m = request(member, "POST", "/auth/login", login, 202)
	if m["step"] != "otp_required" {
		t.Fatal("password reset bypassed OTP")
	}
	request(member, "POST", "/auth/otp/verify", map[string]any{"code": otp(mSecret)}, 200)
	// Admin reset revokes access immediately, requires password AND single-use link.
	reset := request(admin, "POST", path+"/otp-reset-link", map[string]any{"password": aPassword, "code": otp(aSecret), "reason": "verified owner"}, 201)
	ru, _ := url.Parse(reset["url"].(string))
	rt := strings.TrimPrefix(ru.Fragment, "reset-otp=")
	request(member, "GET", "/auth/me", nil, 401)
	request(member, "POST", "/auth/login", login, 403)
	request(member, "POST", "/auth/otp/reset", map[string]any{"token": rt, "password": "wrong"}, 400)
	m = request(member, "POST", "/auth/otp/reset", map[string]any{"token": rt, "password": mPassword}, 202)
	mSecret = m["secret"].(string)
	request(anon, "POST", "/auth/otp/reset", map[string]any{"token": rt, "password": mPassword}, 400)
	request(member, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(mSecret)}, 200)
	// Restart cannot restore challenge/session authority after suspension.
	request(pending, "POST", "/auth/login", login, 202)
	request(admin, "PUT", path, map[string]any{"role": "member", "status": "suspended", "reason": "suspend"}, 200)
	request(pending, "POST", "/auth/otp/verify", map[string]any{"code": otp(mSecret)}, 401)
	request(member, "GET", "/auth/me", nil, 401)
	// Operator rescue targets active admins only and never removes the password.
	_, _, e := app.OperatorOTPReset(ctx, "member", "rescue")
	if e == nil {
		t.Fatal("operator reset non-admin")
	}
	token, _, e := app.OperatorOTPReset(ctx, "admin", "operator identity verification")
	if e != nil {
		t.Fatal(e)
	}
	request(admin, "GET", "/auth/me", nil, 401)
	a = request(admin, "POST", "/auth/otp/reset", map[string]any{"token": token, "password": aPassword}, 202)
	request(admin, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": otp(a["secret"].(string))}, 200)
	var audit int
	app.S.DB.QueryRow(ctx, `SELECT count(*) FROM member_audit WHERE user_id=$1 AND action='otp_operator_reset' AND reason<>''`, aID).Scan(&audit)
	if audit != 1 {
		t.Fatal("missing rescue audit")
	}
	exec(`DELETE FROM otp_failures`)
}
func TestOTPExpiryFailureLimitsAndRestart(t *testing.T) {
	app, srv, clock := newOTPTestServer(t)
	ctx := context.Background()
	c := newOTPTestClient()
	password := "test-expiry-password"
	login := map[string]any{"username": "expiry", "password": password}
	req := func(method, path string, b any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, c, srv.URL, method, path, b)
		if status != want {
			t.Fatalf("%s status %d want %d (%v)", path, status, want, out["error"])
		}
		return out
	}
	ch := req("POST", "/auth/setup", login, 202)
	secret := ch["secret"].(string)
	for i := 0; i < 5; i++ {
		req("POST", "/auth/otp/enroll/confirm", map[string]any{"code": "invalid"}, 400)
	}
	req("POST", "/auth/otp/enroll/confirm", map[string]any{"code": "invalid"}, 401)
	req("POST", "/auth/login", login, 202)
	app.S.DB.Exec(ctx, `UPDATE otp_challenges SET expires_at=now()-interval '1 second'`)
	req("GET", "/auth/otp/status", nil, 401)
	ch = req("POST", "/auth/login", login, 202)
	secret = ch["secret"].(string)
	// Recreating the handler with no Redis still honors durable account failures.
	for i := 0; i < 5; i++ {
		req("POST", "/auth/otp/enroll/confirm", map[string]any{"code": "invalid"}, 400)
	}
	req("POST", "/auth/login", login, 202)
	req("POST", "/auth/otp/enroll/confirm", map[string]any{"code": "invalid"}, 429)
	restarted := &Server{S: app.S, Vault: app.Vault, OTPNow: app.OTPNow}
	other := httptest.NewServer(restarted.Handler())
	defer other.Close()
	status, _ := otpHTTP(t, c, other.URL, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": "invalid"})
	if status != 429 {
		t.Fatalf("restart limit lost: %d", status)
	}
	app.S.DB.Exec(ctx, `DELETE FROM otp_failures`)
	ch = req("GET", "/auth/otp/status", nil, 200)
	secret = ch["secret"].(string)
	clock.Add(30)
	code, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
	req("POST", "/auth/otp/enroll/confirm", map[string]any{"code": code}, 200)
	// Fake pre-MFA sessions and mismatched versions must be rejected.
	cookieURL, _ := url.Parse(srv.URL)
	var sessionHash string
	for _, cookie := range c.client.Jar.Cookies(cookieURL) {
		if cookie.Name == "twstock_session" {
			sessionHash = security.Hash(cookie.Value)
		}
	}
	app.S.DB.Exec(ctx, `UPDATE sessions SET otp_verified_at=NULL WHERE token_hash=$1`, sessionHash)
	req("GET", "/auth/me", nil, 401)
	app.S.DB.Exec(ctx, `UPDATE sessions SET otp_verified_at=now(),auth_version=0 WHERE token_hash=$1`, sessionHash)
	req("GET", "/auth/me", nil, 401)
}

func TestOTPConcurrentBackupAndExpiredReset(t *testing.T) {
	app, srv, clock := newOTPTestServer(t)
	ctx := context.Background()
	a := newOTPTestClient()
	login := map[string]any{"username": "backup_admin", "password": "test-backup-password"}
	status, ch := otpHTTP(t, a, srv.URL, "POST", "/auth/setup", login)
	if status != 202 {
		t.Fatal(status)
	}
	clock.Add(30)
	code, _ := security.TOTP(ch["secret"].(string), time.Unix(clock.Load(), 0))
	status, bound := otpHTTP(t, a, srv.URL, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": code})
	if status != 200 {
		t.Fatal(status)
	}
	backup := bound["recovery_codes"].([]any)[0].(string)
	c1, c2 := newOTPTestClient(), newOTPTestClient()
	for _, c := range []*otpTestClient{c1, c2} {
		if status, _ := otpHTTP(t, c, srv.URL, "POST", "/auth/login", login); status != 202 {
			t.Fatal(status)
		}
	}
	var wg sync.WaitGroup
	out := make(chan int, 2)
	for _, c := range []*otpTestClient{c1, c2} {
		wg.Add(1)
		go func(c *otpTestClient) {
			defer wg.Done()
			status, _ := otpHTTP(t, c, srv.URL, "POST", "/auth/otp/recover", map[string]any{"code": backup})
			out <- status
		}(c)
	}
	wg.Wait()
	close(out)
	passed := 0
	for status := range out {
		if status == 202 {
			passed++
		} else if status != 400 {
			t.Fatal(status)
		}
	}
	if passed != 1 {
		t.Fatal("backup consumed more than once")
	}
	token, _, e := app.OperatorOTPReset(ctx, "backup_admin", "expiry test")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = app.S.DB.Exec(ctx, `UPDATE otp_resets SET expires_at=now()-interval '1 second' WHERE token_hash=$1`, security.Hash(token)); e != nil {
		t.Fatal(e)
	}
	if status, _ := otpHTTP(t, c1, srv.URL, "POST", "/auth/otp/reset", map[string]any{"token": token, "password": "test-backup-password"}); status != 400 {
		t.Fatal("expired reset accepted", status)
	}
	if status, _ := otpHTTP(t, c1, srv.URL, "POST", "/auth/login", login); status != 403 {
		t.Fatal("password bypassed reset gate", status)
	}
}
