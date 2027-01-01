package httpapi

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
	"log"
	"net/http"
	"strings"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
)

const forgotMessage = "若帳號符合條件，將寄送密碼重設信，請查看收件匣與垃圾郵件。"

// Call with the user row locked; all reset producers and consumers use this order.
func invalidatePasswordRecovery(ctx context.Context, tx pgx.Tx, uid int64) error {
	if _, err := tx.Exec(ctx, `UPDATE password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, uid); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE account_mail_queue SET state='cancelled',lease_until=NULL,updated_at=now() WHERE user_id=$1 AND kind='password_reset' AND state IN('pending','sending')`, uid)
	return err
}

func (s *Server) forgotPassword(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Identifier string `json:"identifier"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Identifier = strings.TrimSpace(b.Identifier)
	if b.Identifier == "" || len(b.Identifier) > 254 {
		fail(w, 400, "請輸入帳號或 Email，最多 254 個字元")
		return
	}
	if s.authIPLimit(r, "forgot-password", 50) {
		fail(w, 429, "申請過於頻繁，請稍後再試")
		return
	}
	// All ordinary requests share a response floor; delivery never runs on the request path.
	started := time.Now()
	defer func() {
		if delay := 150*time.Millisecond - time.Since(started); delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
			}
		}
		write(w, 202, map[string]any{"message": forgotMessage, "retry_after_seconds": 60})
	}()
	if s.limited(r.Context(), "auth:forgot-input:"+security.Hash(strings.ToLower(b.Identifier)), 10, time.Hour) {
		return
	}
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		return
	}
	defer tx.Rollback(context.Background())
	var uid, version int64
	var status string
	var eligible bool
	err = tx.QueryRow(r.Context(), `SELECT id,auth_version,status,email_verified_at IS NOT NULL AND coalesce(email,'')<>'' FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1) FOR UPDATE`, b.Identifier).Scan(&uid, &version, &status, &eligible)
	if err != nil || !eligible || (status != "active" && status != "pending") {
		return
	}
	var count int
	var recent bool
	err = tx.QueryRow(r.Context(), `SELECT count(*),coalesce(bool_or(created_at>now()-interval '60 seconds'),false) FROM account_mail_queue WHERE user_id=$1 AND kind='password_reset' AND created_at>now()-interval '1 hour'`, uid).Scan(&count, &recent)
	if err != nil || recent || count >= 5 {
		return
	}
	if err = invalidatePasswordRecovery(r.Context(), tx, uid); err != nil {
		return
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO account_mail_queue(user_id,auth_version,kind) VALUES($1,$2,'password_reset')`, uid, version); err != nil {
		return
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO member_audit(user_id,action,reason) VALUES($1,'password_reset_requested','收到寄送密碼重設信申請；未驗證申請人身分')`, uid); err != nil {
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		log.Print("account mail request could not be persisted")
	}
}

// Independent of market-data workers; a database lease allows restart recovery.
func (s *Server) RunAccountMail(ctx context.Context) {
	conn, err := s.S.DB.Acquire(ctx)
	if err != nil {
		return
	}
	defer conn.Release()
	var locked bool
	if err = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(7712341)`).Scan(&locked); err != nil || !locked {
		return
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock(7712341)`)
	for ctx.Err() == nil {
		worked, err := s.ProcessAccountMail(ctx)
		if err != nil {
			log.Print("account mail queue temporarily unavailable")
		}
		if !worked || err != nil {
			select {
			case <-ctx.Done():
				return
			case <-time.After(2 * time.Second):
			}
		}
	}
}

func (s *Server) ProcessAccountMail(ctx context.Context) (bool, error) {
	var id, uid, version int64
	var kind string
	var attempt, previous int
	err := s.S.DB.QueryRow(ctx, `WITH candidate AS(
 SELECT id,attempts FROM account_mail_queue WHERE (state='pending' AND next_attempt<=now()) OR (state='sending' AND lease_until<now()) ORDER BY next_attempt,id FOR UPDATE SKIP LOCKED LIMIT 1)
 UPDATE account_mail_queue q SET state='sending',attempts=least(q.attempts+1,3),lease_until=now()+interval '2 minutes',updated_at=now()
 FROM candidate c WHERE q.id=c.id RETURNING q.id,q.user_id,q.auth_version,q.kind,q.attempts,c.attempts`).Scan(&id, &uid, &version, &kind, &attempt, &previous)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		return true, err
	}
	defer tx.Rollback(context.Background())
	var currentVersion int64
	var email, name, status string
	var verified bool
	err = tx.QueryRow(ctx, `SELECT auth_version,coalesce(email,''),display_name,status,email_verified_at IS NOT NULL FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&currentVersion, &email, &name, &status, &verified)
	if err != nil {
		return true, err
	}
	var state string
	var currentAttempt int
	var previousHash string
	err = tx.QueryRow(ctx, `SELECT state,attempts,coalesce(token_hash,'') FROM account_mail_queue WHERE id=$1 FOR UPDATE`, id).Scan(&state, &currentAttempt, &previousHash)
	if err != nil {
		return true, err
	}
	if state != "sending" || currentAttempt != attempt {
		return true, nil
	}
	if previousHash != "" {
		if _, err = tx.Exec(ctx, `UPDATE password_resets SET used_at=coalesce(used_at,now()),delivery_state=CASE WHEN delivery_state='sending' THEN 'failed' ELSE delivery_state END WHERE token_hash=$1`, previousHash); err != nil {
			return true, err
		}
	}
	// Whoever let an AI in may have changed the password behind it: that is told all the same.
	if currentVersion != version && kind != "ai_notice" || !verified || email == "" || (status != "active" && status != "pending") || previous >= 3 {
		terminal, reason := "cancelled", "account_changed"
		if previous >= 3 {
			terminal, reason = "failed", "interrupted"
		}
		if _, err = tx.Exec(ctx, `UPDATE account_mail_queue SET state=$2,error_code=$3,lease_until=NULL,updated_at=now() WHERE id=$1`, id, terminal, reason); err != nil {
			return true, err
		}
		return true, tx.Commit(ctx)
	}
	var raw, hash string
	if kind == "password_reset" {
		raw = security.Random(32)
		hash = security.Hash(raw)
		if _, err = tx.Exec(ctx, `UPDATE password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, uid); err != nil {
			return true, err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO password_resets(token_hash,user_id,auth_version,channel,delivery_state,expires_at) VALUES($1,$2,$3,'email','sending',now()+interval '30 minutes')`, hash, uid, version); err != nil {
			return true, err
		}
		if _, err = tx.Exec(ctx, `UPDATE account_mail_queue SET token_hash=$2 WHERE id=$1`, id, hash); err != nil {
			return true, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return true, err
	}

	// Raw tokens exist only in memory and the outgoing message. Never log provider errors.
	code := ""
	config, ready, loadErr := s.loadMailConfig(ctx)
	if loadErr != nil || !ready {
		code = "mail_not_configured"
	}
	data := mailer.TemplateData{Template: "notification", To: email, Name: name, Title: "你的密碼已更新", Body: "你的暮盤帳號密碼已完成重設，所有裝置已登出，接上的 AI 也要重新連線。下次登入請使用新密碼及原本的驗證器。若非本人操作，請立即聯絡管理者。"}
	if kind == "ai_notice" {
		data = mailer.TemplateData{Template: "ai_connection", To: email, Name: name}
		if noticeErr := s.S.DB.QueryRow(ctx, `SELECT n.title,n.body,CASE n.topic WHEN 'passkey' THEN 'passkey' ELSE 'ai_connection' END FROM account_mail_queue q JOIN ai_notices n ON n.id=q.notice_id WHERE q.id=$1`, id).Scan(&data.Title, &data.Body, &data.Template); noticeErr != nil {
			code = "template_failed"
		}
	}
	if kind == "password_reset" {
		origin, _, originErr := configuredOrigin(s.PublicOrigin)
		if originErr != nil || !strings.HasPrefix(origin, "https://") {
			code = "invalid_origin"
		}
		data = mailer.TemplateData{Template: "password_reset", To: email, Name: name, ActionURL: origin + "/#reset-password=" + raw}
	}
	if code == "" {
		message, renderErr := mailer.Render(data)
		if renderErr != nil {
			code = "template_failed"
		} else {
			sender := s.MailSender
			if sender == nil {
				sender = mailer.Send
			}
			sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			if sendErr := sender(sendCtx, config, message); sendErr != nil {
				code = "send_failed"
			}
			cancel()
		}
	}
	finishCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return true, s.finishAccountMail(finishCtx, id, uid, version, attempt, kind, hash, code)
}

func (s *Server) finishAccountMail(ctx context.Context, id, uid, version int64, attempt int, kind, hash, code string) error {
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	var currentVersion int64
	if err = tx.QueryRow(ctx, `SELECT auth_version FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&currentVersion); err != nil {
		return err
	}
	var state string
	var currentAttempt int
	if err = tx.QueryRow(ctx, `SELECT state,attempts FROM account_mail_queue WHERE id=$1 FOR UPDATE`, id).Scan(&state, &currentAttempt); err != nil {
		return err
	}
	if state != "sending" || attempt != currentAttempt {
		return nil
	}
	if currentVersion != version && kind != "ai_notice" {
		if hash != "" {
			if _, err = tx.Exec(ctx, `UPDATE password_resets SET used_at=coalesce(used_at,now()) WHERE token_hash=$1`, hash); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE account_mail_queue SET state='cancelled',error_code='account_changed',lease_until=NULL,updated_at=now() WHERE id=$1`, id)
	} else if code == "" {
		if hash != "" {
			if _, err = tx.Exec(ctx, `UPDATE password_resets SET delivery_state='sent' WHERE token_hash=$1 AND used_at IS NULL`, hash); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE account_mail_queue SET state='sent',error_code='',lease_until=NULL,updated_at=now() WHERE id=$1`, id)
	} else {
		if hash != "" {
			if _, err = tx.Exec(ctx, `UPDATE password_resets SET used_at=coalesce(used_at,now()),delivery_state='failed' WHERE token_hash=$1`, hash); err != nil {
				return err
			}
		}
		state = "pending"
		if attempt >= 3 {
			state = "failed"
		}
		delay := 60
		if attempt >= 2 {
			delay = 300
		}
		_, err = tx.Exec(ctx, `UPDATE account_mail_queue SET state=$2,error_code=$3,lease_until=NULL,next_attempt=now()+$4*interval '1 second',updated_at=now() WHERE id=$1`, id, state, code, delay)
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
