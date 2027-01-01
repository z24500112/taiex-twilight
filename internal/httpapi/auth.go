package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"twstock/internal/security"
)

var usernamePattern = regexp.MustCompile(`^[A-Za-z0-9_.-]{3,32}$`)

func (s *Server) authStatus(w http.ResponseWriter, r *http.Request) {
	var count int
	if e := s.S.DB.QueryRow(r.Context(), "SELECT count(*) FROM users").Scan(&count); e != nil {
		s.dbError(w, e)
		return
	}
	// Whether this address can sign in with a passkey, or which one can.
	write(w, 200, map[string]any{"needs_setup": count == 0, "passkeys": s.passkeys(r) != nil, "passkeys_at": s.passkeyElsewhere(r)})
}
func (s *Server) setup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !usernamePattern.MatchString(body.Username) {
		fail(w, 400, "帳號請使用 3～32 個英文、數字、底線或句點")
		return
	}
	if s.authIPLimit(r, "setup", 10) || s.limited(r.Context(), "auth:setup", 10, time.Minute) {
		fail(w, 429, "嘗試次數過多，請稍後再試")
		return
	}
	hash, e := security.Password(body.Password)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(context.Background())
	if _, e = tx.Exec(r.Context(), "SELECT pg_advisory_xact_lock(7712303)"); e != nil {
		s.dbError(w, e)
		return
	}
	var count int
	tx.QueryRow(r.Context(), "SELECT count(*) FROM users").Scan(&count)
	if count > 0 {
		fail(w, 409, "管理者帳號已建立")
		return
	}
	var uid int64
	if e = tx.QueryRow(r.Context(), "INSERT INTO users(username,password_hash,display_name,role,status) VALUES($1,$2,$1,'admin','active') RETURNING id", body.Username, hash).Scan(&uid); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	s.startOTP(w, r, uid, hash)
}
func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decode(w, r, &body) {
		return
	}
	body.Username = strings.TrimSpace(body.Username)
	if len(body.Username) > 254 || len(body.Password) > 256 || body.Username == "" {
		fail(w, 400, "帳號、Email 或密碼長度不正確")
		return
	}
	if s.authIPLimit(r, "login", 50) {
		fail(w, 429, "登入嘗試過多，請稍後再試")
		return
	}
	var uid int64
	var hash, status string
	var emailRequired bool
	e := s.S.DB.QueryRow(r.Context(), `SELECT id,password_hash,status,email_verification_required AND email_verified_at IS NULL FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1)`, body.Username).Scan(&uid, &hash, &status, &emailRequired)
	limitKey := "auth:login:unknown:" + security.Hash(strings.ToLower(body.Username))
	if e == nil {
		limitKey = fmt.Sprintf("auth:login:user:%d", uid)
	}
	if s.limited(r.Context(), limitKey, 10, 10*time.Minute) {
		fail(w, 429, "登入嘗試過多，請 10 分鐘後再試")
		return
	}
	if e != nil || !security.Verify(body.Password, hash) {
		fail(w, 401, "帳號、Email 或密碼不正確")
		return
	}
	if emailRequired && (status == "pending" || status == "active") {
		s.startEmailVerification(w, r, uid, hash, 202)
		return
	}

	s.startOTP(w, r, uid, hash)
}
func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	u := user(r)
	write(w, 200, map[string]any{"user": u.view(), "csrf": u.CSRF})
}
func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	c, _ := r.Cookie("twstock_session")
	if _, e := s.S.DB.Exec(r.Context(), "DELETE FROM sessions WHERE token_hash=$1", security.Hash(c.Value)); e != nil {
		s.dbError(w, e)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "twstock_session", Value: "", Secure: s.secureCookie(r), Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: -1})
	write(w, 200, map[string]any{"ok": true})
}
func (s *Server) password(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Current string `json:"current_password"`
		New     string `json:"new_password"`
	}
	if !decode(w, r, &body) {
		return
	}
	if s.limited(r.Context(), "auth:password:"+user(r).Username, 10, 10*time.Minute) {
		fail(w, 429, "嘗試次數過多")
		return
	}
	var hash string
	if e := s.S.DB.QueryRow(r.Context(), "SELECT password_hash FROM users WHERE id=$1", user(r).ID).Scan(&hash); e != nil {
		s.dbError(w, e)
		return
	}
	if !security.Verify(body.Current, hash) {
		fail(w, 400, "目前密碼不正確")
		return
	}
	next, e := security.Password(body.New)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	var currentHash string
	if e = tx.QueryRow(r.Context(), "SELECT password_hash FROM users WHERE id=$1 FOR UPDATE", user(r).ID).Scan(&currentHash); e != nil {
		s.dbError(w, e)
		return
	}
	if currentHash != hash {
		fail(w, 409, "密碼已被變更，請重新登入")
		return
	}
	if _, e = tx.Exec(r.Context(), "UPDATE users SET password_hash=$2,auth_version=auth_version+1 WHERE id=$1", user(r).ID, next); e != nil {
		s.dbError(w, e)
		return
	}
	if e = revokeOTPAccess(r.Context(), tx, user(r).ID, "你更改了密碼"); e != nil {
		s.dbError(w, e)
		return
	}
	if _, e = tx.Exec(r.Context(), "UPDATE password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL", user(r).ID); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "twstock_session", Value: "", Secure: s.secureCookie(r), Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	write(w, 200, map[string]any{"ok": true})
}
