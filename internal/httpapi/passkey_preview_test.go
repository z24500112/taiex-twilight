package httpapi

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"testing"
	"time"

	"twstock/internal/mailer"
	"twstock/internal/security"
)

// TestPasskeyPreview serves the sign-in page and 我的帳號 to a browser with a
// device of its own (web/tests/browser/passkeys.cjs) at http://localhost:8081,
// which is the site's address here; http://127.0.0.1:8081 is another one.
// PASSKEY_PREVIEW=1 PREVIEW_WEB_DIR=<vite build> go test -run '^TestPasskeyPreview$' ./internal/httpapi
func TestPasskeyPreview(t *testing.T) {
	if os.Getenv("PASSKEY_PREVIEW") != "1" {
		t.Skip("opt-in browser acceptance")
	}
	f := newPasskeyFixture(t)
	f.app.WebDir = os.Getenv("PREVIEW_WEB_DIR")
	f.app.PublicOrigin, f.app.AdditionalOrigins = "http://localhost:8081", []string{"http://127.0.0.1:8081"}
	f.app.MailSender = func(context.Context, mailer.Config, mailer.Message) error { return nil }
	token, _ := f.app.Vault.EncryptFor("fixture-only-token", mailPurpose)
	f.sql(`UPDATE mail_settings SET enabled=true,from_email='sender@example.com',token_encrypted=$1`, token)
	f.sql(`UPDATE users SET display_name='驗收管理員' WHERE username='keys_admin'`)
	secrets := map[string]string{"keys_admin": f.secret}
	hash, err := security.Password(passkeyPassword)
	if err != nil {
		t.Fatal(err)
	}
	site := f.app.Handler()
	mux := http.NewServeMux()
	mux.Handle("/", site)
	// A member with an authenticator, and the code it shows next.
	mux.HandleFunc("POST /__qa/member/{name}", func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		secret, _ := security.OTPSecret()
		secrets[name] = secret
		var uid int64
		if err := f.app.S.DB.QueryRow(r.Context(), `INSERT INTO users(username,display_name,password_hash,status,otp_status,otp_enabled_at) VALUES($1,'驗收會員',$2,'active','enabled',now()) RETURNING id`, name, hash).Scan(&uid); err != nil {
			fail(w, 500, err.Error())
			return
		}
		kept, _ := f.app.Vault.EncryptFor(secret, otpPurpose(uid))
		_, err := f.app.S.DB.Exec(r.Context(), `UPDATE users SET otp_secret=$2 WHERE id=$1`, uid, kept)
		write(w, 200, map[string]any{"ok": err == nil})
	})
	mux.HandleFunc("GET /__qa/code/{name}", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{"code": f.code(secrets[r.PathValue("name")])})
	})
	// Everybody signed in a while ago.
	mux.HandleFunc("POST /__qa/later", func(w http.ResponseWriter, r *http.Request) {
		f.app.S.DB.Exec(r.Context(), `UPDATE sessions SET otp_verified_at=now()-interval '1 hour'`)
		write(w, 200, map[string]any{"ok": true})
	})
	done := make(chan struct{})
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204); close(done) })
	listener, err := net.Listen("tcp", "127.0.0.1:8081")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go server.Serve(listener)
	select {
	case <-done:
	case <-time.After(50 * time.Minute):
	}
	server.Shutdown(context.Background())
}
