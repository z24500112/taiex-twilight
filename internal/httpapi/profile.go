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
	"unicode/utf8"
)

// Lock the user before the session, matching every credential mutation's lock order.
func currentAccount(ctx context.Context, tx pgx.Tx, r *http.Request) (otpUser, time.Time, time.Time, error) {
	u, e := loadOTPUser(ctx, tx, user(r).ID)
	if e != nil {
		return u, time.Time{}, time.Time{}, e
	}
	var expiry, verified time.Time
	c, e := r.Cookie("twstock_session")
	if e != nil {
		return u, expiry, verified, otpFail(401, "請重新登入")
	}
	if u.Version != user(r).AuthVersion {
		return u, expiry, verified, otpFail(401, "登入狀態已變更，請重新登入")
	}
	e = tx.QueryRow(ctx, `SELECT expires_at,otp_verified_at FROM sessions WHERE token_hash=$1 AND user_id=$2 AND auth_version=$3 AND expires_at>now() AND otp_verified_at IS NOT NULL FOR UPDATE`, security.Hash(c.Value), u.ID, u.Version).Scan(&expiry, &verified)
	if e != nil {
		return u, expiry, verified, otpFail(401, "登入已失效，請重新登入")
	}
	return u, expiry, verified, nil
}
func sessionHash(r *http.Request) string {
	c, _ := r.Cookie("twstock_session")
	return security.Hash(c.Value)
}
func (s *Server) profile(w http.ResponseWriter, r *http.Request) {
	var b struct {
		DisplayName string `json:"display_name"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.DisplayName = strings.TrimSpace(b.DisplayName)
	if utf8.RuneCountInString(b.DisplayName) < 1 || utf8.RuneCountInString(b.DisplayName) > 50 || strings.ContainsAny(b.DisplayName, "\r\n") {
		fail(w, 400, "顯示名稱須為 1～50 字")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		u, _, _, e := currentAccount(r.Context(), tx, r)
		if e != nil {
			return otpResult{}, e
		}
		if _, e = tx.Exec(r.Context(), `UPDATE users SET display_name=$2 WHERE id=$1`, u.ID, b.DisplayName); e != nil {
			return otpResult{}, e
		}
		if _, e = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'profile_updated','更新顯示名稱')`, u.ID); e != nil {
			return otpResult{}, e
		}
		u.DisplayName = b.DisplayName
		return otpResult{body: map[string]any{"user": u.view(), "csrf": user(r).CSRF}}, nil
	})
}

type accountEmail struct {
	ID, Email, Hash, Delivery string
	Attempts                  int
	Created, Expires          time.Time
}

func loadAccountEmail(ctx context.Context, tx pgx.Tx, r *http.Request) (accountEmail, error) {
	var c accountEmail
	e := tx.QueryRow(ctx, `SELECT id,email,code_hash,delivery_state,attempts,created_at,expires_at FROM email_changes WHERE user_id=$1 AND session_hash=$2 AND auth_version=$3 AND used_at IS NULL FOR UPDATE`, user(r).ID, sessionHash(r), user(r).AuthVersion).Scan(&c.ID, &c.Email, &c.Hash, &c.Delivery, &c.Attempts, &c.Created, &c.Expires)
	return c, e
}
func (c accountEmail) view() map[string]any {
	return map[string]any{"email": c.Email, "expires_at": c.Expires, "resend_at": c.Created.Add(time.Minute), "attempts_remaining": 5 - c.Attempts, "delivery_state": c.Delivery, "expired": !c.Expires.After(time.Now())}
}
func uniqueAccountEmail(ctx context.Context, tx pgx.Tx, uid int64, email string) error {
	// Serialize competing changes to the same address, including uniqueness recheck.
	if _, e := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,13))`, email); e != nil {
		return e
	}
	var exists bool
	if e := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id<>$1 AND (lower(email)=$2 OR lower(username)=$2))`, uid, email).Scan(&exists); e != nil {
		return e
	}
	if exists {
		return otpFail(409, "此 Email 已被使用，請選擇其他信箱")
	}
	return nil
}
func (s *Server) emailChange(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Email string `json:"email"`
		proof
	}
	resend := strings.HasSuffix(r.URL.Path, "/resend")
	if r.Method == "POST" && !resend && !decode(w, r, &b) {
		return
	}
	if r.Method == "POST" && s.authIPLimit(r, "email-change", 30) {
		fail(w, 429, "操作過於頻繁，請稍後再試")
		return
	}
	var config mailer.Config
	if r.Method == "POST" {
		var ready bool
		var e error
		config, ready, e = s.loadMailConfig(r.Context())
		if e != nil || !ready {
			fail(w, 503, "寄信服務尚未就緒，請稍後再試")
			return
		}
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx := r.Context()
		u, _, _, e := currentAccount(ctx, tx, r)
		if e != nil {
			return otpResult{}, e
		}
		c, findErr := loadAccountEmail(ctx, tx, r)
		if findErr != nil && findErr != pgx.ErrNoRows {
			return otpResult{}, findErr
		}
		if r.Method == "GET" {
			var v any
			if findErr == nil {
				v = c.view()
			}
			return otpResult{body: map[string]any{"challenge": v}}, nil
		}
		if r.Method == "DELETE" {
			if findErr == nil {
				_, e = tx.Exec(ctx, `UPDATE email_changes SET used_at=now() WHERE id=$1`, c.ID)
			}
			return otpResult{body: map[string]any{"ok": true}}, e
		}
		email := c.Email
		if resend {
			if findErr != nil {
				return otpResult{}, otpFail(409, "沒有可重寄的申請，請重新確認身分")
			}
		} else {
			var valid bool
			email, valid = normalizeMemberEmail(b.Email)
			email = strings.ToLower(email)
			if !valid {
				return otpResult{}, otpFail(400, "請填寫有效的 Email")
			}
			if u.Email != nil && strings.EqualFold(*u.Email, email) && u.EmailVerifiedAt != nil {
				return otpResult{}, otpFail(409, "目前信箱已完成驗證")
			}
		}
		var count int
		var recent bool
		if e = tx.QueryRow(ctx, `SELECT count(*),coalesce(bool_or(created_at>now()-interval '60 seconds'),false) FROM email_changes WHERE user_id=$1 AND created_at>now()-interval '1 hour'`, u.ID).Scan(&count, &recent); e != nil {
			return otpResult{}, e
		}
		if recent || count >= 5 {
			return otpResult{}, otpFail(429, "驗證信每分鐘可寄一次，每小時最多五次，請稍後再試")
		}
		if e = uniqueAccountEmail(ctx, tx, u.ID, email); e != nil {
			return otpResult{}, e
		}
		if !resend {
			if _, e = s.stepUp(ctx, tx, r, b.proof); e != nil {
				return otpResult{}, e
			}
		}
		n, e := rand.Int(rand.Reader, big.NewInt(1000000))
		if e != nil {
			return otpResult{}, e
		}
		code := fmt.Sprintf("%06d", n.Int64())
		c = accountEmail{ID: security.Random(32), Email: email, Expires: time.Now().Add(15 * time.Minute), Delivery: "pending"}
		c.Hash = security.Hash(c.ID + ":" + code)
		if _, e = tx.Exec(ctx, `UPDATE email_changes SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, u.ID); e != nil {
			return otpResult{}, e
		}
		if e = tx.QueryRow(ctx, `INSERT INTO email_changes(id,user_id,session_hash,auth_version,email,code_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING created_at`, c.ID, u.ID, sessionHash(r), u.Version, email, c.Hash, c.Expires).Scan(&c.Created); e != nil {
			return otpResult{}, e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'email_change_requested','寄送信箱驗證申請')`, u.ID); e != nil {
			return otpResult{}, e
		}
		body := map[string]any{}
		return otpResult{body: body, status: 202, afterCommit: func() {
			m, err := mailer.Render(mailer.TemplateData{Template: "email_change", To: email, Name: u.DisplayName, Code: code})
			send := s.MailSender
			if send == nil {
				send = mailer.Send
			}
			if err == nil {
				err = send(ctx, config, m)
			}
			c.Delivery = "sent"
			if err != nil {
				c.Delivery = "failed"
			}
			// Sending failure leaves a retryable challenge; never log provider details or codes.
			persistCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, dbErr := s.S.DB.Exec(persistCtx, `UPDATE email_changes SET delivery_state=$2 WHERE id=$1`, c.ID, c.Delivery)
			if dbErr != nil {
				c.Delivery = "unknown"
			}
			body["challenge"] = c.view()
		}}, nil
	})
}
func (s *Server) emailChangeVerify(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Code string `json:"code"`
	}
	if !decode(w, r, &b) {
		return
	}
	if s.authIPLimit(r, "email-change-verify", 40) {
		fail(w, 429, "驗證過於頻繁，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx := r.Context()
		u, expiry, verified, e := currentAccount(ctx, tx, r)
		if e != nil {
			return otpResult{}, e
		}
		c, e := loadAccountEmail(ctx, tx, r)
		if e == pgx.ErrNoRows {
			return otpResult{}, otpFail(409, "驗證申請已失效，請重新開始")
		}
		if e != nil {
			return otpResult{}, e
		}
		if !c.Expires.After(time.Now()) {
			return otpResult{}, otpFail(400, "驗證碼已到期，請重新寄送")
		}
		if c.Attempts >= 5 {
			return otpResult{}, otpFail(429, "錯誤次數已達上限，請重新寄送")
		}
		h := security.Hash(c.ID + ":" + b.Code)
		if len(b.Code) != 6 || subtle.ConstantTimeCompare([]byte(h), []byte(c.Hash)) != 1 {
			if _, e = tx.Exec(ctx, `UPDATE email_changes SET attempts=attempts+1 WHERE id=$1`, c.ID); e != nil {
				return otpResult{}, e
			}
			return otpResult{}, &otpFailure{status: 400, message: "驗證碼不正確，請使用最新一封信的六位數驗證碼", commit: true}
		}
		if e = uniqueAccountEmail(ctx, tx, u.ID, c.Email); e != nil {
			return otpResult{}, e
		}
		// The sign-in goes on under a new token, and still by the same passkey.
		var passkey *int64
		if e = tx.QueryRow(ctx, `SELECT passkey_id FROM sessions WHERE token_hash=$1`, sessionHash(r)).Scan(&passkey); e != nil {
			return otpResult{}, e
		}
		// The index also protects against registrations racing this transaction.
		if _, e = tx.Exec(ctx, `SAVEPOINT email_unique`); e != nil {
			return otpResult{}, e
		}
		_, e = tx.Exec(ctx, `UPDATE users SET email=$2,email_verified_at=now(),email_verification_required=true,auth_version=auth_version+1 WHERE id=$1`, u.ID, c.Email)
		if e != nil {
			_, _ = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT email_unique`)
			if strings.Contains(e.Error(), "23505") {
				return otpResult{}, otpFail(409, "此 Email 已被使用，請選擇其他信箱")
			}
			return otpResult{}, e
		}
		if e = revokeOTPAccess(ctx, tx, u.ID, "你更換了信箱"); e != nil {
			return otpResult{}, e
		}
		if _, e = tx.Exec(ctx, `UPDATE password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, u.ID); e != nil {
			return otpResult{}, e
		}
		u.Version++
		u.Email = &c.Email
		at := time.Now()
		u.EmailVerifiedAt = &at
		u.EmailVerificationRequired = true
		token, csrf := security.Random(32), security.Random(32)
		if _, e = tx.Exec(ctx, `INSERT INTO sessions(token_hash,user_id,csrf,expires_at,otp_verified_at,auth_version,passkey_id) VALUES($1,$2,$3,$4,$5,$6,$7)`, security.Hash(token), u.ID, csrf, expiry, verified, u.Version, passkey); e != nil {
			return otpResult{}, e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'email_changed','完成信箱驗證並撤銷其他登入')`, u.ID); e != nil {
			return otpResult{}, e
		}
		return otpResult{body: map[string]any{"user": u.view(), "csrf": csrf, "message": "Email 已更新並驗證，其他裝置已登出。"}, session: token, expires: expiry, clearChallenge: true}, nil
	})
}
