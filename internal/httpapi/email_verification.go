package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"fmt"
	"github.com/jackc/pgx/v5"
	"math/big"
	"net/http"
	"strings"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
)

const emailCookie = "twstock_email"

type emailUser struct {
	ID, Version             int64
	Email, Password, Status string
	Required, Verified      bool
}
type emailChallenge struct {
	Raw, Hash, CSRF, Code, CodeHash, Delivery string
	Expires, Created                          time.Time
	Attempts                                  int
}

func loadEmailUser(ctx context.Context, tx pgx.Tx, uid int64) (emailUser, error) {
	var u emailUser
	err := tx.QueryRow(ctx, `SELECT id,coalesce(email,''),password_hash,status,auth_version,email_verification_required,email_verified_at IS NOT NULL FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&u.ID, &u.Email, &u.Password, &u.Status, &u.Version, &u.Required, &u.Verified)
	if err != nil {
		return u, otpFail(401, "驗證流程已失效，請重新登入")
	}
	if u.Status != "pending" && u.Status != "active" {
		return u, otpFail(403, "帳號目前無法驗證，請聯絡管理者")
	}
	if !u.Required || u.Verified || u.Email == "" {
		return u, otpFail(409, "此帳號無須再次驗證 Email，請返回登入")
	}
	return u, nil
}
func (s *Server) emailError(w http.ResponseWriter, err error) {
	if v, ok := err.(*otpFailure); ok {
		fail(w, v.status, v.message)
	} else {
		s.dbError(w, err)
	}
}
func (s *Server) issueEmail(ctx context.Context, tx pgx.Tx, u emailUser) (emailChallenge, error) {
	var c emailChallenge
	var count int
	var recent bool
	if err := tx.QueryRow(ctx, `SELECT count(*),coalesce(bool_or(created_at>now()-interval '60 seconds'),false) FROM email_challenges WHERE user_id=$1 AND created_at>now()-interval '1 hour'`, u.ID).Scan(&count, &recent); err != nil {
		return c, err
	}
	if recent || count >= 5 {
		return c, otpFail(429, "驗證信每分鐘可寄一次，每小時最多五次，請稍後再試")
	}
	n, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		return c, err
	}
	c.Raw, c.CSRF, c.Code = security.Random(32), security.Random(32), fmt.Sprintf("%06d", n.Int64())
	c.Hash = security.Hash(c.Raw)
	c.CodeHash = security.Hash(c.Raw + ":" + c.Code)
	c.Expires = time.Now().Add(15 * time.Minute)
	if _, err = tx.Exec(ctx, `UPDATE email_challenges SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, u.ID); err != nil {
		return c, err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM email_challenges WHERE user_id=$1 AND expires_at<now()-interval '7 days'`, u.ID); err != nil {
		return c, err
	}
	err = tx.QueryRow(ctx, `INSERT INTO email_challenges(token_hash,user_id,email,csrf,code_hash,auth_version,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING created_at`, c.Hash, u.ID, u.Email, c.CSRF, c.CodeHash, u.Version, c.Expires).Scan(&c.Created)
	return c, err
}
func (s *Server) emailCookieSet(w http.ResponseWriter, r *http.Request, raw string) {
	age := 900
	if raw == "" {
		age = -1
	}
	http.SetCookie(w, &http.Cookie{Name: emailCookie, Value: raw, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: s.secureCookie(r), MaxAge: age})
}
func emailHint(email string) string {
	local, domain, _ := strings.Cut(email, "@")
	if local != "" {
		local = local[:1]
	}
	return local + "***@" + domain
}
func emailView(u emailUser, c emailChallenge) map[string]any {
	message := "請輸入 Email 中的六位數驗證碼，完成後再由管理者審核。"
	if c.Delivery == "not_configured" {
		message = "註冊申請已保留，寄信服務尚未啟用；請待服務啟用後重新登入寄送驗證信。"
	}
	if c.Delivery == "failed" {
		message = "驗證信暫時無法寄出；請稍後重新寄送或聯絡管理者。"
	}
	return map[string]any{"step": "email_verification_required", "status": u.Status, "csrf": c.CSRF, "email_hint": emailHint(u.Email), "expires_at": c.Expires, "resend_at": c.Created.Add(time.Minute), "delivery_status": c.Delivery, "message": message}
}
func (s *Server) deliverEmailChallenge(w http.ResponseWriter, r *http.Request, u emailUser, c emailChallenge, status int) {
	config, ready, err := s.loadMailConfig(r.Context())
	c.Delivery = "not_configured"
	if err != nil {
		c.Delivery = "failed"
	} else if ready {
		send := s.MailSender
		if send == nil {
			send = mailer.Send
		}
		message, renderErr := mailer.Render(mailer.TemplateData{Template: "registration", To: u.Email, Code: c.Code})
		if renderErr != nil {
			err = renderErr
		} else {
			err = send(r.Context(), config, message)
		}
		if err != nil {
			c.Delivery = "failed"
		} else {
			c.Delivery = "sent"
		}
	}
	// Never persist or log the code, SMTP token, or provider error text.
	_, err = s.S.DB.Exec(r.Context(), `UPDATE email_challenges SET delivery_state=$2 WHERE token_hash=$1`, c.Hash, c.Delivery)
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.emailCookieSet(w, r, c.Raw)
	write(w, status, emailView(u, c))
}
func (s *Server) startEmailVerification(w http.ResponseWriter, r *http.Request, uid int64, passwordHash string, status int) {
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	u, err := loadEmailUser(r.Context(), tx, uid)
	if err != nil {
		s.emailError(w, err)
		return
	}
	if u.Password != passwordHash {
		fail(w, 401, "密碼已變更，請重新登入")
		return
	}
	c, err := s.issueEmail(r.Context(), tx, u)
	if err != nil {
		s.emailError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return
	}
	s.deliverEmailChallenge(w, r, u, c, status)
}
func (s *Server) loadEmailChallenge(r *http.Request, tx pgx.Tx, checkCSRF bool) (emailUser, emailChallenge, error) {
	var u emailUser
	var c emailChallenge
	cookie, err := r.Cookie(emailCookie)
	if err != nil || len(cookie.Value) > 128 {
		return u, c, otpFail(401, "請先使用帳號或 Email 與密碼登入，取得驗證流程")
	}
	c.Raw, c.Hash = cookie.Value, security.Hash(cookie.Value)
	var uid int64
	if err = tx.QueryRow(r.Context(), `SELECT user_id FROM email_challenges WHERE token_hash=$1`, c.Hash).Scan(&uid); err != nil {
		return u, c, otpFail(401, "驗證流程已失效，請重新登入")
	}
	u, err = loadEmailUser(r.Context(), tx, uid)
	if err != nil {
		return u, c, err
	}
	err = tx.QueryRow(r.Context(), `SELECT csrf,code_hash,attempts,expires_at,created_at,delivery_state FROM email_challenges WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() AND auth_version=$2 AND email=$3 FOR UPDATE`, c.Hash, u.Version, u.Email).Scan(&c.CSRF, &c.CodeHash, &c.Attempts, &c.Expires, &c.Created, &c.Delivery)
	if err != nil {
		return u, c, otpFail(401, "驗證流程已使用或到期，請重新登入")
	}
	if checkCSRF && subtle.ConstantTimeCompare([]byte(r.Header.Get("X-CSRF-Token")), []byte(c.CSRF)) != 1 {
		return u, c, otpFail(403, "驗證請求無效，請重新登入")
	}
	return u, c, nil
}
func (s *Server) emailStatus(w http.ResponseWriter, r *http.Request) {
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	u, c, err := s.loadEmailChallenge(r, tx, false)
	if err != nil {
		s.emailError(w, err)
		return
	}
	write(w, 200, emailView(u, c))
}
func (s *Server) emailVerify(w http.ResponseWriter, r *http.Request) {
	if s.authIPLimit(r, "email-verify", 50) {
		fail(w, 429, "驗證嘗試過多，請稍後再試")
		return
	}
	var b struct {
		Code string `json:"code"`
	}
	if !decode(w, r, &b) {
		return
	}
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	u, c, err := s.loadEmailChallenge(r, tx, true)
	if err != nil {
		s.emailError(w, err)
		return
	}
	if c.Attempts >= 5 {
		fail(w, 429, "此驗證碼已超過嘗試次數，請重新寄送")
		return
	}
	code := strings.TrimSpace(b.Code)
	if len(code) != 6 || subtle.ConstantTimeCompare([]byte(security.Hash(c.Raw+":"+code)), []byte(c.CodeHash)) != 1 {
		if _, err = tx.Exec(r.Context(), `UPDATE email_challenges SET attempts=attempts+1 WHERE token_hash=$1`, c.Hash); err == nil {
			err = tx.Commit(r.Context())
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
		fail(w, 400, "驗證碼不正確，請確認最新一封驗證信")
		return
	}
	if _, err = tx.Exec(r.Context(), `UPDATE email_challenges SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, u.ID); err != nil {
		s.dbError(w, err)
		return
	}
	if _, err = tx.Exec(r.Context(), `UPDATE users SET email_verified_at=now(),updated_at=now() WHERE id=$1`, u.ID); err != nil {
		s.dbError(w, err)
		return
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO member_audit(user_id,action,reason) VALUES($1,'email_verified','會員完成信箱驗證')`, u.ID); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return
	}
	s.emailCookieSet(w, r, "")
	write(w, 200, map[string]any{"step": "email_verified", "message": "Email 已驗證，請等候管理者核准後再登入。"})
}
func (s *Server) emailResend(w http.ResponseWriter, r *http.Request) {
	if s.authIPLimit(r, "email-resend", 20) {
		fail(w, 429, "寄送嘗試過多，請稍後再試")
		return
	}
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	u, _, err := s.loadEmailChallenge(r, tx, true)
	if err != nil {
		s.emailError(w, err)
		return
	}
	c, err := s.issueEmail(r.Context(), tx, u)
	if err != nil {
		s.emailError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return
	}
	s.deliverEmailChallenge(w, r, u, c, 202)
}
func (s *Server) emailCancel(w http.ResponseWriter, r *http.Request) {
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	_, c, err := s.loadEmailChallenge(r, tx, true)
	if err != nil {
		s.emailError(w, err)
		return
	}
	if _, err = tx.Exec(r.Context(), `UPDATE email_challenges SET used_at=now() WHERE token_hash=$1`, c.Hash); err == nil {
		err = tx.Commit(r.Context())
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	s.emailCookieSet(w, r, "")
	write(w, 200, map[string]any{"ok": true})
}
