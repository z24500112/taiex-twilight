package httpapi

import (
	"context"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/http"
	"strings"
	"time"
	"twstock/internal/security"
	"unicode/utf8"
)

const otpCookie = "twstock_otp"

type otpUser struct {
	identity
	Password, Secret  string
	Version, LastStep int64
}
type otpChallenge struct {
	Hash, CSRF, Purpose, Secret string
	Version                     int64
	Attempts                    int
	Expires                     time.Time
}
type otpFailure struct {
	status  int
	message string
	commit  bool
	// code tells the page what a failure is, where it has to act on it.
	code string
}

func (e *otpFailure) Error() string          { return e.message }
func otpFail(code int, message string) error { return &otpFailure{status: code, message: message} }

type otpResult struct {
	afterCommit                  func()
	body                         map[string]any
	status                       int
	session, challenge           string
	expires                      time.Time
	clearSession, clearChallenge bool
}

func (s *Server) otpNow() time.Time {
	if s.OTPNow != nil {
		return s.OTPNow()
	}
	return time.Now()
}
func (s *Server) otpTransaction(w http.ResponseWriter, r *http.Request, fn func(pgx.Tx) (otpResult, error)) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(context.Background())
	result, e := fn(tx)
	if e != nil {
		var f *otpFailure
		if errors.As(e, &f) {
			if f.commit {
				if e = tx.Commit(r.Context()); e != nil {
					s.dbError(w, e)
					return
				}
			}
			if f.code != "" {
				write(w, f.status, map[string]any{"error": f.message, "code": f.code})
				return
			}
			fail(w, f.status, f.message)
			return
		}
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	set := func(name, value string, clear bool) {
		c := &http.Cookie{Name: name, Value: value, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: strings.HasPrefix(s.origin(r), "https://"), Expires: result.expires}
		if clear {
			c.MaxAge = -1
			c.Expires = time.Unix(1, 0)
		}
		http.SetCookie(w, c)
	}
	if result.clearSession {
		set("twstock_session", "", true)
	}
	if result.clearChallenge {
		set(otpCookie, "", true)
	}
	if result.session != "" {
		set("twstock_session", result.session, false)
	}
	if result.challenge != "" {
		set(otpCookie, result.challenge, false)
	}
	if result.status == 0 {
		result.status = 200
	}
	if result.afterCommit != nil {
		result.afterCommit()
	}
	write(w, result.status, result.body)
}
func loadOTPUser(ctx context.Context, tx pgx.Tx, uid int64) (otpUser, error) {
	var u otpUser
	e := tx.QueryRow(ctx, `SELECT id,username,display_name,email,email_verified_at,email_verification_required,role,status,password_hash,otp_status,otp_secret,auth_version,otp_last_step,otp_enabled_at,created_at FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&u.ID, &u.Username, &u.DisplayName, &u.Email, &u.EmailVerifiedAt, &u.EmailVerificationRequired, &u.Role, &u.Status, &u.Password, &u.OTPStatus, &u.Secret, &u.Version, &u.LastStep, &u.OTPEnabledAt, &u.CreatedAt)
	if errors.Is(e, pgx.ErrNoRows) {
		return u, otpFail(401, "登入已失效，請重新登入")
	}
	if e != nil {
		return u, e
	}
	if u.Status != "active" {
		message := map[string]string{"pending": "帳號尚待管理者審核", "rejected": "註冊申請未通過審核，請聯絡管理者", "suspended": "帳號已停權，請聯絡管理者"}
		return u, otpFail(403, message[u.Status])
	}
	if u.EmailVerificationRequired && u.EmailVerifiedAt == nil {
		return u, otpFail(403, "請先完成 Email 驗證")
	}
	u.AuthVersion = u.Version
	return u, nil
}
func otpPurpose(uid int64) string { return fmt.Sprintf("otp:v1:user:%d", uid) }
func (s *Server) newChallenge(ctx context.Context, tx pgx.Tx, u otpUser, purpose string) (otpResult, error) {
	if s.Vault == nil {
		return otpResult{}, otpFail(503, "驗證服務尚未就緒")
	}
	raw, csrf := security.Random(32), security.Random(32)
	ttl := 5 * time.Minute
	encrypted := ""
	if purpose != "verify" {
		ttl = 10 * time.Minute
		secret, e := security.OTPSecret()
		if e != nil {
			return otpResult{}, e
		}
		encrypted, e = s.Vault.EncryptFor(secret, otpPurpose(u.ID))
		if e != nil {
			return otpResult{}, e
		}
	}
	expires := time.Now().Add(ttl)
	_, e := tx.Exec(ctx, `INSERT INTO otp_challenges(token_hash,user_id,csrf,purpose,secret,auth_version,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)`, security.Hash(raw), u.ID, csrf, purpose, encrypted, u.Version, expires)
	if e != nil {
		return otpResult{}, e
	}
	if _, e = tx.Exec(ctx, `DELETE FROM otp_challenges WHERE expires_at<now()-interval '1 day'`); e != nil {
		return otpResult{}, e
	}
	if _, e = tx.Exec(ctx, `DELETE FROM otp_failures WHERE created_at<now()-interval '1 day'`); e != nil {
		return otpResult{}, e
	}
	body, e := s.challengeView(u, otpChallenge{CSRF: csrf, Purpose: purpose, Secret: encrypted, Expires: expires})
	return otpResult{body: body, status: 202, challenge: raw, expires: expires}, e
}
func (s *Server) challengeView(u otpUser, c otpChallenge) (map[string]any, error) {
	step := "otp_required"
	if c.Purpose != "verify" {
		step = "enrollment_required"
	}
	body := map[string]any{"step": step, "csrf": c.CSRF, "expires_at": c.Expires}
	if c.Purpose != "verify" {
		if s.Vault == nil {
			return nil, otpFail(503, "驗證服務尚未就緒")
		}
		secret, e := s.Vault.DecryptFor(c.Secret, otpPurpose(u.ID))
		if e != nil {
			return nil, e
		}
		body["secret"] = secret
		body["otpauth_uri"] = security.OTPURI(secret, u.Username)
	}
	return body, nil
}
func (s *Server) startOTP(w http.ResponseWriter, r *http.Request, uid int64, passwordHash string) {
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		u, e := loadOTPUser(r.Context(), tx, uid)
		if e != nil {
			return otpResult{}, e
		}
		if u.Password != passwordHash {
			return otpResult{}, otpFail(401, "登入資料已變更，請重新登入")
		}
		if u.OTPStatus == "reset_required" {
			return otpResult{}, otpFail(403, "驗證器待重新綁定，請使用管理者提供的 OTP 重設連結")
		}
		purpose := "verify"
		if u.OTPStatus == "unbound" {
			purpose = "enroll"
		}
		if c, e := r.Cookie(otpCookie); e == nil {
			if _, e = tx.Exec(r.Context(), `DELETE FROM otp_challenges WHERE token_hash=$1 AND user_id=$2`, security.Hash(c.Value), u.ID); e != nil {
				return otpResult{}, e
			}
		}
		result, e := s.newChallenge(r.Context(), tx, u, purpose)
		result.clearSession = true
		return result, e
	})
}
func (s *Server) withChallenge(w http.ResponseWriter, r *http.Request, fn func(pgx.Tx, otpUser, otpChallenge) (otpResult, error)) {
	if s.authIPLimit(r, "otp", 60) {
		fail(w, 429, "驗證嘗試過多，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		cookie, e := r.Cookie(otpCookie)
		if e != nil || len(cookie.Value) > 128 {
			return otpResult{}, otpFail(401, "驗證流程已失效，請重新登入")
		}
		hash := security.Hash(cookie.Value)
		var uid int64
		if e = tx.QueryRow(r.Context(), `SELECT user_id FROM otp_challenges WHERE token_hash=$1`, hash).Scan(&uid); e != nil {
			if errors.Is(e, pgx.ErrNoRows) {
				return otpResult{}, otpFail(401, "驗證流程已失效，請重新登入")
			}
			return otpResult{}, e
		}
		u, e := loadOTPUser(r.Context(), tx, uid)
		if e != nil {
			return otpResult{}, e
		}
		var c otpChallenge
		c.Hash = hash
		e = tx.QueryRow(r.Context(), `SELECT csrf,purpose,secret,auth_version,expires_at,attempts FROM otp_challenges WHERE token_hash=$1 AND used_at IS NULL FOR UPDATE`, hash).Scan(&c.CSRF, &c.Purpose, &c.Secret, &c.Version, &c.Expires, &c.Attempts)
		if errors.Is(e, pgx.ErrNoRows) {
			return otpResult{}, otpFail(401, "驗證流程已使用，請重新登入")
		}
		if e != nil {
			return otpResult{}, e
		}
		if c.Version != u.Version || !c.Expires.After(time.Now()) || c.Attempts >= 5 {
			return otpResult{}, otpFail(401, "驗證流程已到期或嘗試次數已用完，請重新登入")
		}
		if r.Method != "GET" && r.Header.Get("X-CSRF-Token") != c.CSRF {
			return otpResult{}, otpFail(403, "驗證流程不符，請重新登入")
		}
		return fn(tx, u, c)
	})
}
func (s *Server) otpStatus(w http.ResponseWriter, r *http.Request) {
	s.withChallenge(w, r, func(tx pgx.Tx, u otpUser, c otpChallenge) (otpResult, error) {
		body, e := s.challengeView(u, c)
		return otpResult{body: body}, e
	})
}
func otpBudget(ctx context.Context, tx pgx.Tx, uid int64) error {
	var count int
	if e := tx.QueryRow(ctx, `SELECT count(*) FROM otp_failures WHERE user_id=$1 AND created_at>now()-interval '10 minutes'`, uid).Scan(&count); e != nil {
		return e
	}
	if count >= 10 {
		return otpFail(429, "驗證嘗試過多，請 10 分鐘後再試")
	}
	return nil
}
func otpWrong(ctx context.Context, tx pgx.Tx, uid int64, challenge string) error {
	if _, e := tx.Exec(ctx, `INSERT INTO otp_failures(user_id) VALUES($1)`, uid); e != nil {
		return e
	}
	if challenge != "" {
		if _, e := tx.Exec(ctx, `UPDATE otp_challenges SET attempts=attempts+1 WHERE token_hash=$1`, challenge); e != nil {
			return e
		}
	}
	return &otpFailure{status: 400, message: "驗證碼不正確、已使用或已過期；請使用新的一組驗證碼", commit: true}
}
func (s *Server) validateOTP(ctx context.Context, tx pgx.Tx, u otpUser, code, challenge string) (int64, error) {
	if e := otpBudget(ctx, tx, u.ID); e != nil {
		return 0, e
	}
	if s.Vault == nil {
		return 0, otpFail(503, "驗證服務尚未就緒")
	}
	secret, e := s.Vault.DecryptFor(u.Secret, otpPurpose(u.ID))
	if e != nil {
		return 0, e
	}
	step, ok := security.VerifyTOTP(secret, code, s.otpNow(), u.LastStep)
	if !ok {
		return 0, otpWrong(ctx, tx, u.ID, challenge)
	}
	return step, nil
}
func newRecovery(ctx context.Context, tx pgx.Tx, uid int64) ([]string, error) {
	codes, e := security.RecoveryCodes()
	if e != nil {
		return nil, e
	}
	if _, e = tx.Exec(ctx, `DELETE FROM otp_recovery_codes WHERE user_id=$1`, uid); e != nil {
		return nil, e
	}
	for _, code := range codes {
		if _, e = tx.Exec(ctx, `INSERT INTO otp_recovery_codes(user_id,code_hash) VALUES($1,$2)`, uid, security.RecoveryHash(code)); e != nil {
			return nil, e
		}
	}
	return codes, nil
}

// issueOTPSession signs a member in; passkey is the one it was done with, if any.
func issueOTPSession(ctx context.Context, tx pgx.Tx, u otpUser, passkey *int64) (otpResult, error) {
	token, csrf := security.Random(32), security.Random(32)
	expires := time.Now().Add(7 * 24 * time.Hour)
	_, e := tx.Exec(ctx, `INSERT INTO sessions(token_hash,user_id,csrf,expires_at,otp_verified_at,auth_version,passkey_id) VALUES($1,$2,$3,$4,now(),$5,$6)`, security.Hash(token), u.ID, csrf, expires, u.Version, passkey)
	return otpResult{body: map[string]any{"step": "authenticated", "user": u.view(), "csrf": csrf}, session: token, expires: expires, clearChallenge: true}, e
}
func (s *Server) otpConfirm(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Code string `json:"code"`
	}
	if !decode(w, r, &b) {
		return
	}
	enroll := strings.HasSuffix(r.URL.Path, "/enroll/confirm")
	s.withChallenge(w, r, func(tx pgx.Tx, u otpUser, c otpChallenge) (otpResult, error) {
		ctx := r.Context()
		if enroll == (c.Purpose == "verify") {
			return otpResult{}, otpFail(400, "驗證步驟不符，請重新登入")
		}
		var codes []string
		if enroll {
			if e := otpBudget(ctx, tx, u.ID); e != nil {
				return otpResult{}, e
			}
			if s.Vault == nil {
				return otpResult{}, otpFail(503, "驗證服務尚未就緒")
			}
			secret, e := s.Vault.DecryptFor(c.Secret, otpPurpose(u.ID))
			if e != nil {
				return otpResult{}, e
			}
			step, ok := security.VerifyTOTP(secret, b.Code, s.otpNow(), -1)
			if !ok {
				return otpResult{}, otpWrong(ctx, tx, u.ID, c.Hash)
			}
			if _, e = tx.Exec(ctx, `UPDATE users SET otp_secret=$2,otp_status='enabled',otp_enabled_at=now(),otp_last_step=$3,auth_version=auth_version+1 WHERE id=$1`, u.ID, c.Secret, step); e != nil {
				return otpResult{}, e
			}
			if e = revokeOTPAccess(ctx, tx, u.ID, "兩步驟驗證已重新綁定"); e != nil {
				return otpResult{}, e
			}
			codes, e = newRecovery(ctx, tx, u.ID)
			if e != nil {
				return otpResult{}, e
			}
			if _, e = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'otp_bound',$2)`, u.ID, map[string]string{"enroll": "首次綁定", "replace": "更換驗證器", "recover": "救援重新綁定"}[c.Purpose]); e != nil {
				return otpResult{}, e
			}
			u.Version++
			u.OTPStatus = "enabled"
			at := time.Now()
			u.OTPEnabledAt = &at
		} else {
			if u.OTPStatus != "enabled" {
				return otpResult{}, otpFail(401, "驗證器狀態已變更，請重新登入")
			}
			step, e := s.validateOTP(ctx, tx, u, b.Code, c.Hash)
			if e != nil {
				return otpResult{}, e
			}
			if _, e = tx.Exec(ctx, `UPDATE users SET otp_last_step=$2 WHERE id=$1`, u.ID, step); e != nil {
				return otpResult{}, e
			}
			if _, e = tx.Exec(ctx, `UPDATE otp_challenges SET used_at=now() WHERE token_hash=$1`, c.Hash); e != nil {
				return otpResult{}, e
			}
		}
		result, e := issueOTPSession(ctx, tx, u, nil)
		if codes != nil {
			result.body["recovery_codes"] = codes
		}
		return result, e
	})
}

// Caller must hold the user row lock. Used by every credential/status change.
// revokeOTPAccess signs a member out everywhere after the account changed, and
// tells of the AIs that went with it; why is what changed, as said to them.
func revokeOTPAccess(ctx context.Context, tx pgx.Tx, uid int64, why string) error {
	if _, e := tx.Exec(ctx, "DELETE FROM email_challenges WHERE user_id=$1", uid); e != nil {
		return e
	}
	for _, query := range []string{`UPDATE email_changes SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, `DELETE FROM sessions WHERE user_id=$1`, `DELETE FROM otp_challenges WHERE user_id=$1`, `DELETE FROM otp_resets WHERE user_id=$1`, `DELETE FROM passkey_challenges WHERE user_id=$1`} {
		if _, e := tx.Exec(ctx, query, uid); e != nil {
			return e
		}
	}
	return aiAccountChanged(ctx, tx, uid, why)
}
func (s *Server) otpRecover(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Code string `json:"code"`
	}
	if !decode(w, r, &b) {
		return
	}
	s.withChallenge(w, r, func(tx pgx.Tx, u otpUser, c otpChallenge) (otpResult, error) {
		ctx := r.Context()
		if c.Purpose != "verify" || u.OTPStatus != "enabled" {
			return otpResult{}, otpFail(400, "此流程不能使用備援碼")
		}
		if e := otpBudget(ctx, tx, u.ID); e != nil {
			return otpResult{}, e
		}
		tag, e := tx.Exec(ctx, `UPDATE otp_recovery_codes SET used_at=now() WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL`, u.ID, security.RecoveryHash(b.Code))
		if e != nil {
			return otpResult{}, e
		}
		if tag.RowsAffected() != 1 {
			return otpResult{}, otpWrong(ctx, tx, u.ID, c.Hash)
		}
		if _, e = tx.Exec(ctx, `UPDATE otp_challenges SET used_at=now() WHERE token_hash=$1`, c.Hash); e != nil {
			return otpResult{}, e
		}
		if _, e = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action) VALUES($1,$1,'otp_recovery')`, u.ID); e != nil {
			return otpResult{}, e
		}
		return s.newChallenge(ctx, tx, u, "recover")
	})
}
func (s *Server) otpCancel(w http.ResponseWriter, r *http.Request) {
	s.withChallenge(w, r, func(tx pgx.Tx, u otpUser, c otpChallenge) (otpResult, error) {
		_, e := tx.Exec(r.Context(), `DELETE FROM otp_challenges WHERE token_hash=$1`, c.Hash)
		return otpResult{body: map[string]any{"ok": true}, clearChallenge: true}, e
	})
}

// stepUp makes sure it is still the member, before what matters to who gets
// into the account: by the password and a code, or by a passkey.
func (s *Server) stepUp(ctx context.Context, tx pgx.Tx, r *http.Request, p proof) (otpUser, error) {
	u, e := loadOTPUser(ctx, tx, user(r).ID)
	if e != nil {
		return u, e
	}
	if u.Version != user(r).AuthVersion || u.OTPStatus != "enabled" {
		return u, otpFail(401, "登入狀態已變更，請重新登入")
	}
	if e = otpBudget(ctx, tx, u.ID); e != nil {
		return u, e
	}
	if p.withPasskey() {
		return u, s.confirmPasskey(ctx, tx, r, u.ID, p.Passkey)
	}
	if !security.Verify(p.Password, u.Password) {
		return u, otpWrong(ctx, tx, u.ID, "")
	}
	step, e := s.validateOTP(ctx, tx, u, p.Code, "")
	if e != nil {
		return u, e
	}
	_, e = tx.Exec(ctx, `UPDATE users SET otp_last_step=$2 WHERE id=$1`, u.ID, step)
	return u, e
}
func (s *Server) otpSecurity(w http.ResponseWriter, r *http.Request) {
	var b proof
	if !decode(w, r, &b) {
		return
	}
	if s.authIPLimit(r, "otp-security", 30) {
		fail(w, 429, "驗證嘗試過多，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		u, e := s.stepUp(r.Context(), tx, r, b)
		if e != nil {
			return otpResult{}, e
		}
		if strings.HasSuffix(r.URL.Path, "/replace") {
			return s.newChallenge(r.Context(), tx, u, "replace")
		}
		codes, e := newRecovery(r.Context(), tx, u.ID)
		if e != nil {
			return otpResult{}, e
		}
		_, e = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action) VALUES($1,$1,'otp_codes_renewed')`, u.ID)
		return otpResult{body: map[string]any{"recovery_codes": codes}}, e
	})
}
func createOTPReset(ctx context.Context, tx pgx.Tx, uid int64, actor *int64, reason string) (string, time.Time, error) {
	var version int64
	e := tx.QueryRow(ctx, `UPDATE users SET otp_status='reset_required',otp_secret='',otp_last_step=-1,auth_version=auth_version+1 WHERE id=$1 AND status='active' RETURNING auth_version`, uid).Scan(&version)
	if errors.Is(e, pgx.ErrNoRows) {
		return "", time.Time{}, otpFail(409, "僅能重設啟用中的會員")
	}
	if e != nil {
		return "", time.Time{}, e
	}
	if e = revokeOTPAccess(ctx, tx, uid, "兩步驟驗證已被重設"); e != nil {
		return "", time.Time{}, e
	}
	if _, e = tx.Exec(ctx, `DELETE FROM otp_recovery_codes WHERE user_id=$1`, uid); e != nil {
		return "", time.Time{}, e
	}
	if e = dropPasskeys(ctx, tx, uid, "兩步驟驗證已被重設"); e != nil {
		return "", time.Time{}, e
	}
	token := security.Random(32)
	expires := time.Now().Add(30 * time.Minute)
	if _, e = tx.Exec(ctx, `INSERT INTO otp_resets(token_hash,user_id,auth_version,expires_at) VALUES($1,$2,$3,$4)`, security.Hash(token), uid, version, expires); e != nil {
		return "", time.Time{}, e
	}
	action := "otp_admin_reset"
	if actor == nil {
		action = "otp_operator_reset"
	}
	_, e = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$2,$3,$4)`, actor, uid, action, reason)
	return token, expires, e
}
func (s *Server) adminOTPReset(w http.ResponseWriter, r *http.Request) {
	uid, e := id(r)
	if e != nil {
		fail(w, 400, "會員編號不正確")
		return
	}
	var b struct {
		Reason string `json:"reason"`
		proof
	}
	if !decode(w, r, &b) {
		return
	}
	b.Reason = strings.TrimSpace(b.Reason)
	if b.Reason == "" || utf8.RuneCountInString(b.Reason) > 500 {
		fail(w, 400, "請填寫 1～500 字的重設原因")
		return
	}
	if s.authIPLimit(r, "otp-admin", 30) {
		fail(w, 429, "操作過於頻繁")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		// Same lock ordering as role changes; prevents cross-admin reset deadlocks.
		if _, e := tx.Exec(r.Context(), `SELECT pg_advisory_xact_lock(7712309)`); e != nil {
			return otpResult{}, e
		}
		actor, e := s.stepUp(r.Context(), tx, r, b.proof)
		if e != nil {
			return otpResult{}, e
		}
		if !actor.admin() {
			return otpResult{}, otpFail(403, "此操作僅限管理者")
		}
		if uid == actor.ID {
			return otpResult{}, otpFail(400, "請從帳號安全更換自己的驗證器，或使用備援碼救援")
		}
		token, expires, e := createOTPReset(r.Context(), tx, uid, &actor.ID, b.Reason)
		return otpResult{status: 201, body: map[string]any{"url": s.canonicalOrigin(r) + "/#reset-otp=" + token, "expires_at": expires}}, e
	})
}
func (s *Server) otpReset(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.Token) < 32 || len(b.Token) > 128 || len(b.Password) > 256 {
		fail(w, 400, "重設資料不正確")
		return
	}
	if s.authIPLimit(r, "otp-reset", 15) {
		fail(w, 429, "嘗試次數過多，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx := r.Context()
		hash := security.Hash(b.Token)
		var uid int64
		if e := tx.QueryRow(ctx, `SELECT user_id FROM otp_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()`, hash).Scan(&uid); e != nil {
			if errors.Is(e, pgx.ErrNoRows) {
				return otpResult{}, otpFail(400, "重設連結無效、已使用或已到期")
			}
			return otpResult{}, e
		}
		u, e := loadOTPUser(ctx, tx, uid)
		if e != nil {
			return otpResult{}, e
		}
		if e = otpBudget(ctx, tx, uid); e != nil {
			return otpResult{}, e
		}
		if !security.Verify(b.Password, u.Password) {
			return otpResult{}, otpWrong(ctx, tx, uid, "")
		}
		tag, e := tx.Exec(ctx, `UPDATE otp_resets SET used_at=now() WHERE token_hash=$1 AND auth_version=$2 AND used_at IS NULL AND expires_at>now()`, hash, u.Version)
		if e != nil {
			return otpResult{}, e
		}
		if tag.RowsAffected() != 1 || u.OTPStatus != "reset_required" {
			return otpResult{}, otpFail(400, "重設連結無效、已使用或已到期")
		}
		result, e := s.newChallenge(ctx, tx, u, "recover")
		result.clearSession = true
		return result, e
	})
}

// Operator-only entry point, never routed over HTTP. Requires access to the host/database.
func (s *Server) OperatorOTPReset(ctx context.Context, username, reason string) (string, time.Time, error) {
	if strings.TrimSpace(reason) == "" || utf8.RuneCountInString(reason) > 500 {
		return "", time.Time{}, errors.New("請填寫 1～500 字的維運救援原因")
	}
	tx, e := s.S.DB.Begin(ctx)
	if e != nil {
		return "", time.Time{}, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7712309)`); e != nil {
		return "", time.Time{}, e
	}
	var uid int64
	if e = tx.QueryRow(ctx, `SELECT id FROM users WHERE lower(username)=lower($1) AND role='admin' AND status='active' FOR UPDATE`, username).Scan(&uid); e != nil {
		return "", time.Time{}, errors.New("找不到啟用中的管理者")
	}
	token, expires, e := createOTPReset(ctx, tx, uid, nil, reason)
	if e != nil {
		return "", time.Time{}, e
	}
	if e = tx.Commit(ctx); e != nil {
		return "", time.Time{}, e
	}
	return token, expires, nil
}
