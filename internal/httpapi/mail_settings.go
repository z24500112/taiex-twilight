package httpapi

import (
	"context"
	"net/http"
	"strings"
	"time"
	"twstock/internal/mailer"
	"unicode/utf8"
)

const mailPurpose = "smtp:v1:cloudflare"

func (s *Server) loadMailConfig(ctx context.Context) (mailer.Config, bool, error) {
	var config mailer.Config
	var enabled bool
	var encrypted string
	err := s.S.DB.QueryRow(ctx, `SELECT enabled,from_email,from_name,token_encrypted FROM mail_settings WHERE id=1`).Scan(&enabled, &config.FromEmail, &config.FromName, &encrypted)
	if err != nil || !enabled || encrypted == "" || config.FromEmail == "" {
		return config, false, err
	}
	config.Token, err = s.Vault.DecryptFor(encrypted, mailPurpose)
	return config, err == nil, err
}
func (s *Server) mailSettings(w http.ResponseWriter, r *http.Request) {
	rows, err := s.S.JSON(r.Context(), `SELECT jsonb_build_object('enabled',enabled,'from_email',from_email,'from_name',from_name,'configured',token_encrypted<>'','token_mask',CASE WHEN token_encrypted<>'' THEN '••••••••' ELSE '' END,'last_test_at',last_test_at,'last_test_ok',last_test_ok,'updated_at',updated_at) FROM mail_settings WHERE id=1`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	deliveries, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',q.id,'display_name',u.display_name,'kind',q.kind,'state',q.state,'attempts',q.attempts,'error_code',q.error_code,'created_at',q.created_at,'next_attempt',q.next_attempt) FROM account_mail_queue q JOIN users u ON u.id=q.user_id ORDER BY q.id DESC LIMIT 20`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"deliveries": deliveries, "settings": rows[0], "host": mailer.Host, "port": mailer.Port, "username": "api_token", "security": "TLS"})
}
func (s *Server) mailSettingsSave(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Enabled   bool   `json:"enabled"`
		FromEmail string `json:"from_email"`
		FromName  string `json:"from_name"`
		Token     string `json:"token"`
		Remove    bool   `json:"remove_token"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.FromName = strings.TrimSpace(b.FromName)
	b.Token = strings.TrimSpace(b.Token)
	email, valid := normalizeMemberEmail(b.FromEmail)
	if (b.Enabled || strings.TrimSpace(b.FromEmail) != "") && !valid {
		fail(w, 400, "請填寫有效的寄件 Email")
		return
	}
	if b.FromName == "" {
		b.FromName = "暮盤"
	}
	if utf8.RuneCountInString(b.FromName) > 80 || strings.ContainsAny(b.FromName, "\r\n") || len(b.Token) > 4096 || strings.ContainsAny(b.Token, "\r\n") || b.Remove && b.Token != "" {
		fail(w, 400, "寄件名稱或金鑰格式不正確")
		return
	}
	tx, err := s.S.DB.Begin(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(context.Background())
	var encrypted string
	if err = tx.QueryRow(r.Context(), `SELECT token_encrypted FROM mail_settings WHERE id=1 FOR UPDATE`).Scan(&encrypted); err != nil {
		s.dbError(w, err)
		return
	}
	if b.Remove {
		encrypted = ""
		b.Enabled = false
	}
	if b.Token != "" {
		encrypted, err = s.Vault.EncryptFor(b.Token, mailPurpose)
		if err != nil {
			s.dbError(w, err)
			return
		}
	}
	if b.Enabled && encrypted == "" {
		fail(w, 400, "請先設定 Cloudflare 寄信 API Token")
		return
	}
	if _, err = tx.Exec(r.Context(), `UPDATE mail_settings SET enabled=$1,from_email=$2,from_name=$3,token_encrypted=$4,updated_at=now(),last_test_at=NULL,last_test_ok=NULL WHERE id=1`, b.Enabled, email, b.FromName, encrypted); err != nil {
		s.dbError(w, err)
		return
	}
	if _, err = tx.Exec(r.Context(), `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'mail_settings','更新寄信服務設定')`, user(r).ID); err != nil {
		s.dbError(w, err)
		return
	}
	if err = tx.Commit(r.Context()); err != nil {
		s.dbError(w, err)
		return
	}
	s.mailSettings(w, r)
}
func (s *Server) mailSettingsTest(w http.ResponseWriter, r *http.Request) {
	if s.limited(r.Context(), "mail:test:"+user(r).Username, 5, 10*time.Minute) {
		fail(w, 429, "測試寄信過於頻繁，請稍後再試")
		return
	}
	var b struct {
		To       string `json:"to"`
		Template string `json:"template"`
	}
	if !decode(w, r, &b) {
		return
	}
	message, renderErr := mailer.Render(mailer.TemplateData{Template: b.Template, Preview: true})
	if renderErr != nil || b.Template == "notification" {
		fail(w, 400, "請選擇有效的郵件模板")
		return
	}
	email, valid := normalizeMemberEmail(b.To)
	if !valid {
		fail(w, 400, "請填寫有效的測試收件 Email")
		return
	}
	config, ready, err := s.loadMailConfig(r.Context())
	if err != nil {
		s.dbError(w, err)
		return
	}
	if !ready {
		fail(w, 409, "請先儲存並啟用寄信設定")
		return
	}
	send := s.MailSender
	if send == nil {
		send = mailer.Send
	}
	message.To = email
	err = send(r.Context(), config, message)
	ok := err == nil
	if _, dbErr := s.S.DB.Exec(r.Context(), `UPDATE mail_settings SET last_test_at=now(),last_test_ok=$1 WHERE id=1`, ok); dbErr != nil {
		s.dbError(w, dbErr)
		return
	}
	if !ok {
		fail(w, 502, "寄信服務未接受測試信，請確認寄件網域、API Token 權限及網路連線後重試")
		return
	}
	write(w, 200, map[string]any{"ok": true, "message": "寄信服務已接受測試信，請確認收件匣及垃圾郵件；服務接受不等於已送達。"})
}

func (s *Server) mailPreview(w http.ResponseWriter, r *http.Request) {
	kind := r.URL.Query().Get("template")
	if kind != "" && kind != "registration" && kind != "email_change" && kind != "password_reset" {
		fail(w, 400, "請選擇有效的郵件模板")
		return
	}
	m, err := mailer.Preview(kind)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"subject": m.Subject, "html": m.HTML, "text": m.Text, "template_version": mailer.TemplateVersion})
}
