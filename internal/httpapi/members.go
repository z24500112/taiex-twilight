package httpapi

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"
	"twstock/internal/security"
	"unicode/utf8"
)

func (u identity) admin() bool { return u.Role == "admin" && u.Status == "active" }
func (u identity) view() map[string]any {
	return map[string]any{"created_at": u.CreatedAt, "id": u.ID, "username": u.Username, "display_name": u.DisplayName, "email": u.Email, "email_verified_at": u.EmailVerifiedAt, "email_verification_required": u.EmailVerificationRequired, "role": u.Role, "status": u.Status, "otp_status": u.OTPStatus, "otp_enabled_at": u.OTPEnabledAt, "capabilities": map[string]bool{"manage_members": u.admin(), "manage_data": u.admin(), "manage_sources": u.admin(), "manage_rules": u.admin()}}
}
func (s *Server) admin(next http.HandlerFunc) http.HandlerFunc {
	return s.protect(func(w http.ResponseWriter, r *http.Request) {
		if !user(r).admin() {
			fail(w, 403, "此操作僅限管理者")
			return
		}
		next(w, r)
	})
}

// visitor is where a request comes from. Behind the tunnel every visitor has
// the tunnel's address and the tunnel names the visitor; nobody but this
// computer comes in without it.
func visitor(r *http.Request) string {
	if at, err := netip.ParseAddr(r.Header.Get("CF-Connecting-IP")); err == nil {
		if at = at.Unmap().WithZone(""); at.Is6() {
			// Whoever has one address of version 6 has the 64 bits below it.
			whole, _ := at.Prefix(64)
			return whole.String()
		}
		return at.String()
	}
	if ip, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return ip
	}
	return r.RemoteAddr
}

// authIPLimit counts what is asked for before anybody is known, by where it
// comes from: one who keeps asking must not use up the others' turns. All of
// them together have twenty times as many.
func (s *Server) authIPLimit(r *http.Request, action string, max int) bool {
	return s.limited(r.Context(), "auth:ip:"+action+":"+security.Hash(visitor(r)), max, 10*time.Minute) || s.limited(r.Context(), "auth:all:"+action, 20*max, 10*time.Minute)
}

func (s *Server) register(w http.ResponseWriter, r *http.Request) {
	if s.authIPLimit(r, "register", 10) {
		fail(w, 429, "註冊嘗試過多，請稍後再試")
		return
	}
	var b struct {
		Username    string `json:"username"`
		DisplayName string `json:"display_name"`
		Email       string `json:"email"`
		Password    string `json:"password"`
		Confirm     string `json:"confirm_password"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Username = strings.TrimSpace(b.Username)
	b.DisplayName = strings.TrimSpace(b.DisplayName)
	if !usernamePattern.MatchString(b.Username) || b.DisplayName == "" || utf8.RuneCountInString(b.DisplayName) > 50 {
		fail(w, 400, "帳號須為 3～32 個英數字或符號，顯示名稱須為 1～50 字")
		return
	}
	if b.Password != b.Confirm {
		fail(w, 400, "兩次密碼不一致")
		return
	}
	email, validEmail := normalizeMemberEmail(b.Email)
	if !validEmail {
		fail(w, 400, "請填寫有效的 Email，最多 254 個字元")
		return
	}
	hash, e := security.Password(b.Password)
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
	var initialized bool
	if e = tx.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1 FROM users)").Scan(&initialized); e != nil {
		s.dbError(w, e)
		return
	}
	if !initialized {
		fail(w, 409, "請先建立初始管理者")
		return
	}
	var uid int64
	e = tx.QueryRow(r.Context(), `INSERT INTO users(username,display_name,password_hash,email,email_verification_required) VALUES($1,$2,$3,$4,true) ON CONFLICT DO NOTHING RETURNING id`, b.Username, b.DisplayName, hash, email).Scan(&uid)
	if e != nil {
		fail(w, 409, "帳號或 Email 已被使用")
		return
	}
	if _, e = tx.Exec(r.Context(), `INSERT INTO member_audit(user_id,action,after_value) VALUES($1,'register','{"status":"pending","role":"member"}')`, uid); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	s.startEmailVerification(w, r, uid, hash, 201)
}
func (s *Server) adminUsers(w http.ResponseWriter, r *http.Request) {
	page := boundedInt(r.URL.Query().Get("page"), 1, 1, 100000)
	size := boundedInt(r.URL.Query().Get("page_size"), 25, 1, 100)
	q, status, role := r.URL.Query().Get("q"), r.URL.Query().Get("status"), r.URL.Query().Get("role")
	var total int
	e := s.S.DB.QueryRow(r.Context(), `SELECT count(*) FROM users WHERE ($1='' OR username ILIKE '%'||$1||'%' OR display_name ILIKE '%'||$1||'%' OR email ILIKE '%'||$1||'%') AND ($2='' OR status=$2) AND ($3='' OR role=$3)`, q, status, role).Scan(&total)
	if e != nil {
		s.dbError(w, e)
		return
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',id,'username',username,'display_name',display_name,'email',email,'email_verified_at',email_verified_at,'email_verification_required',email_verification_required,'role',role,'status',status,'created_at',created_at,'reviewed_at',reviewed_at,'review_reason',review_reason,'otp_status',otp_status,'otp_enabled_at',otp_enabled_at,'passkeys',(SELECT count(*) FROM passkeys p WHERE p.user_id=users.id)) FROM users WHERE ($1='' OR username ILIKE '%'||$1||'%' OR display_name ILIKE '%'||$1||'%' OR email ILIKE '%'||$1||'%') AND ($2='' OR status=$2) AND ($3='' OR role=$3) ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,id DESC LIMIT $4 OFFSET $5`, q, status, role, size, (page-1)*size)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows, "total": total, "page": page, "total_pages": pages})
}
func (s *Server) adminUserUpdate(w http.ResponseWriter, r *http.Request) {
	uid, e := id(r)
	if e != nil {
		fail(w, 400, "會員編號不正確")
		return
	}
	var b struct {
		Role   string `json:"role"`
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Reason = strings.TrimSpace(b.Reason)
	if (b.Role != "admin" && b.Role != "member") || (b.Status != "pending" && b.Status != "active" && b.Status != "rejected" && b.Status != "suspended") || b.Reason == "" || utf8.RuneCountInString(b.Reason) > 500 {
		fail(w, 400, "請選擇有效角色、狀態，並填寫 1～500 字的異動原因")
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(context.Background())
	if _, e = tx.Exec(r.Context(), "SELECT pg_advisory_xact_lock(7712309)"); e != nil {
		s.dbError(w, e)
		return
	}
	// Recheck actor after serialization: simultaneous demotion must not retain authority.
	var authorized bool
	e = tx.QueryRow(r.Context(), `SELECT role='admin' AND status='active' FROM users WHERE id=$1`, user(r).ID).Scan(&authorized)
	if e != nil || !authorized {
		fail(w, 403, "管理權限已變更，請重新登入")
		return
	}
	var oldRole, oldStatus string
	var emailReady bool
	if e = tx.QueryRow(r.Context(), `SELECT role,status,(NOT email_verification_required OR email_verified_at IS NOT NULL) FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&oldRole, &oldStatus, &emailReady); e != nil {
		fail(w, 404, "找不到會員")
		return
	}
	if b.Status == "active" && !emailReady {
		fail(w, 409, "會員須先完成 Email 驗證才能啟用")
		return
	}
	if oldRole == "admin" && oldStatus == "active" && (b.Role != "admin" || b.Status != "active") {
		var n int
		if e = tx.QueryRow(r.Context(), `SELECT count(*) FROM users WHERE role='admin' AND status='active'`).Scan(&n); e != nil {
			s.dbError(w, e)
			return
		}
		if n <= 1 {
			fail(w, 409, "不可停權或降級最後一位啟用中的管理者")
			return
		}
	}
	before, _ := json.Marshal(map[string]string{"role": oldRole, "status": oldStatus})
	after, _ := json.Marshal(map[string]string{"role": b.Role, "status": b.Status})
	if _, e = tx.Exec(r.Context(), `UPDATE users SET role=$2,status=$3,reviewed_by=$4,reviewed_at=now(),review_reason=$5,updated_at=now(),auth_version=auth_version+1 WHERE id=$1`, uid, b.Role, b.Status, user(r).ID, b.Reason); e != nil {
		s.dbError(w, e)
		return
	}
	if _, e = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason,before_value,after_value) VALUES($1,$2,'update',$3,$4,$5)`, user(r).ID, uid, b.Reason, before, after); e != nil {
		s.dbError(w, e)
		return
	}
	{
		if e = revokeOTPAccess(r.Context(), tx, uid, "管理員更新了你的帳號"); e != nil {
			s.dbError(w, e)
			return
		}
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
func (s *Server) adminUserAudit(w http.ResponseWriter, r *http.Request) {
	uid, e := id(r)
	if e != nil {
		fail(w, 400, "會員編號不正確")
		return
	}
	rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(a)||jsonb_build_object('actor_name',CASE WHEN a.action='otp_operator_reset' THEN '主機維運者' ELSE COALESCE(u.display_name,'會員自行操作') END) FROM member_audit a LEFT JOIN users u ON u.id=a.actor_id WHERE a.user_id=$1 ORDER BY a.id DESC LIMIT 100`, uid)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows})
}
func (s *Server) adminResetLink(w http.ResponseWriter, r *http.Request) {
	uid, e := id(r)
	if e != nil {
		fail(w, 400, "會員編號不正確")
		return
	}
	var b struct {
		Reason string `json:"reason"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Reason = strings.TrimSpace(b.Reason)
	if b.Reason == "" || utf8.RuneCountInString(b.Reason) > 500 {
		fail(w, 400, "請填寫 1～500 字的重設原因")
		return
	}
	if s.limited(r.Context(), "auth:reset-create:"+user(r).Username, 20, 10*time.Minute) {
		fail(w, 429, "產生連結過於頻繁")
		return
	}
	token := security.Random(32)
	expires := time.Now().Add(30 * time.Minute)
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(context.Background())
	var version int64
	if e = tx.QueryRow(r.Context(), `SELECT auth_version FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&version); e != nil {
		fail(w, 404, "找不到會員")
		return
	}
	if e = invalidatePasswordRecovery(r.Context(), tx, uid); e != nil {
		s.dbError(w, e)
		return
	}
	if _, e = tx.Exec(r.Context(), `INSERT INTO password_resets(token_hash,user_id,created_by,expires_at,auth_version) VALUES($1,$2,$3,$4,$5)`, security.Hash(token), uid, user(r).ID, expires, version); e != nil {
		s.dbError(w, e)
		return
	}
	if _, e = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$2,'reset_link',$3)`, user(r).ID, uid, b.Reason); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 201, map[string]any{"url": s.canonicalOrigin(r) + "/#reset-password=" + token, "expires_at": expires})
}
func (s *Server) resetPassword(w http.ResponseWriter, r *http.Request) {
	if s.authIPLimit(r, "reset", 15) {
		fail(w, 429, "嘗試次數過多，請稍後再試")
		return
	}
	var b struct {
		Token    string `json:"token"`
		Password string `json:"password"`
		Confirm  string `json:"confirm_password"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.Token) < 32 || len(b.Token) > 128 || b.Password != b.Confirm {
		fail(w, 400, "重設憑證或確認密碼不正確")
		return
	}
	hash, e := security.Password(b.Password)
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
	var uid int64
	if e = tx.QueryRow(r.Context(), `SELECT user_id FROM password_resets WHERE token_hash=$1`, security.Hash(b.Token)).Scan(&uid); e != nil {
		fail(w, 400, "重設連結無效、已使用或已到期")
		return
	}
	// Same lock order as reset creation, then atomically consume the token.
	var version int64
	var status string
	var verified bool
	if e = tx.QueryRow(r.Context(), `SELECT auth_version,status,email_verified_at IS NOT NULL AND coalesce(email,'')<>'' FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&version, &status, &verified); e != nil {
		s.dbError(w, e)
		return
	}
	if status != "active" && status != "pending" {
		fail(w, 400, "重設連結無效、已使用或已到期")
		return
	}
	tag, e := tx.Exec(r.Context(), `UPDATE password_resets SET used_at=now() WHERE token_hash=$1 AND auth_version=$2 AND used_at IS NULL AND expires_at>now() AND delivery_state IN('manual','sent') AND (channel='admin' OR $3)`, security.Hash(b.Token), version, verified)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if tag.RowsAffected() != 1 {
		fail(w, 400, "重設連結無效、已使用或已到期")
		return
	}
	if _, e = tx.Exec(r.Context(), `UPDATE users SET password_hash=$2,updated_at=now(),auth_version=auth_version+1 WHERE id=$1`, uid, hash); e != nil {
		s.dbError(w, e)
		return
	}
	if e = revokeOTPAccess(r.Context(), tx, uid, "密碼已重設"); e != nil {
		s.dbError(w, e)
		return
	}
	if e = invalidatePasswordRecovery(r.Context(), tx, uid); e != nil {
		s.dbError(w, e)
		return
	}
	if verified {
		if _, e = tx.Exec(r.Context(), `INSERT INTO account_mail_queue(user_id,auth_version,kind) VALUES($1,$2,'password_changed')`, uid, version+1); e != nil {
			s.dbError(w, e)
			return
		}
	}

	if _, e = tx.Exec(r.Context(), `INSERT INTO member_audit(user_id,action) VALUES($1,'password_reset')`, uid); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true, "message": "密碼已重設，請重新登入。"})
}
