package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
)

// Opt-in disposable browser acceptance server. All identities and keys are test fixtures.
// These helper routes are compiled into tests only, never the shipped server.
func TestOTPPreview(t *testing.T) {
	if os.Getenv("OTP_PREVIEW") != "1" {
		t.Skip("opt-in isolated OTP UI acceptance")
	}
	app, srv, clock := newOTPTestServer(t)
	app.WebDir = "/preview-web"
	admin := newOTPTestClient()
	password := "OTPPreviewOnly123!"
	_, initial := otpHTTP(t, admin, srv.URL, "POST", "/auth/setup", map[string]any{"username": "otp_preview_admin", "password": password})
	secret := initial["secret"].(string)
	clock.Add(30)
	code, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
	status, out := otpHTTP(t, admin, srv.URL, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": code})
	if status != 200 {
		t.Fatal("fixture enrollment failed")
	}
	_ = out
	hash, e := security.Password(password)
	if e != nil {
		t.Fatal(e)
	}
	var enrollID, memberID int64
	if e = app.S.DB.QueryRow(context.Background(), `INSERT INTO users(username,display_name,password_hash,status) VALUES('otp_preview_enroll','綁定畫面驗收',$1,'active') RETURNING id`, hash).Scan(&enrollID); e != nil {
		t.Fatal(e)
	}
	// Create the member through an unbound fixture, then bind with the real HTTP flow.
	if e = app.S.DB.QueryRow(context.Background(), `INSERT INTO users(username,display_name,password_hash,status) VALUES('otp_preview_member','一般會員驗收',$1,'active') RETURNING id`, hash).Scan(&memberID); e != nil {
		t.Fatal(e)
	}
	member := newOTPTestClient()
	_, m := otpHTTP(t, member, srv.URL, "POST", "/auth/login", map[string]any{"username": "otp_preview_member", "password": password})
	mSecret := m["secret"].(string)
	clock.Add(30)
	code, _ = security.TOTP(mSecret, time.Unix(clock.Load(), 0))
	if status, _ := otpHTTP(t, member, srv.URL, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": code}); status != 200 {
		t.Fatal("member fixture")
	}
	if _, e = app.S.DB.Exec(context.Background(), `UPDATE users SET email='member@example.com',email_verified_at=now() WHERE id=$1`, memberID); e != nil {
		t.Fatal(e)
	}
	if _, e = app.S.DB.Exec(context.Background(), `INSERT INTO users(username,display_name,password_hash,email,email_verification_required) VALUES('email_pending','等待信箱驗證',$1,'pending@example.com',true)`, hash); e != nil {
		t.Fatal(e)
	}
	encrypted, _ := app.Vault.EncryptFor("fixture-only-token", mailPurpose)
	app.S.DB.Exec(context.Background(), `UPDATE mail_settings SET enabled=true,from_email='sender@example.com',token_encrypted=$1`, encrypted)
	app.MailSender = func(context.Context, mailer.Config, mailer.Message) error { return nil }
	mux := http.NewServeMux()
	mux.Handle("/", app.Handler())
	base, _ := url.Parse(srv.URL)
	adopt := func(w http.ResponseWriter, r *http.Request, c *otpTestClient) {
		for _, cookie := range c.client.Jar.Cookies(base) {
			copy := *cookie
			copy.Path = "/"
			copy.HttpOnly = true
			copy.SameSite = http.SameSiteStrictMode
			http.SetCookie(w, &copy)
		}
		http.Redirect(w, r, "/", http.StatusSeeOther)
	}
	mux.HandleFunc("GET /__qa/admin", func(w http.ResponseWriter, r *http.Request) { adopt(w, r, admin) })
	mux.HandleFunc("GET /__qa/member", func(w http.ResponseWriter, r *http.Request) { adopt(w, r, member) })
	mux.HandleFunc("GET /__qa/enroll", func(w http.ResponseWriter, r *http.Request) {
		rr := httptest.NewRecorder()
		app.startOTP(rr, r, enrollID, hash)
		for _, cookie := range rr.Result().Cookies() {
			http.SetCookie(w, cookie)
		}
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})
	mux.HandleFunc("GET /__qa/next-code", func(w http.ResponseWriter, r *http.Request) {
		clock.Add(30)
		code, _ := security.TOTP(secret, time.Unix(clock.Load(), 0))
		json.NewEncoder(w).Encode(map[string]string{"test_code": code})
	})
	done := make(chan struct{})
	var once sync.Once
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, r *http.Request) { once.Do(func() { close(done) }); w.WriteHeader(204) })
	server := &http.Server{Addr: ":8080", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if e := server.ListenAndServe(); e != http.ErrServerClosed {
			t.Log(e)
			once.Do(func() { close(done) })
		}
	}()
	t.Log("Isolated OTP acceptance server on 8080; fixtures only")
	select {
	case <-done:
	case <-time.After(30 * time.Minute):
	}
	server.Shutdown(context.Background())
}
