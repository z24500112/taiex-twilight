package httpapi

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/jobs"
	"twstock/internal/mailer"
	"twstock/internal/pinenotify"
)

// PineNotifyMailer sends a Pine script notification to its owner: to the
// member's verified address, through the site's mail service. A member
// without one, or a site whose mail is switched off, cannot be mailed however
// often it is tried.
func (s *Server) PineNotifyMailer() pinenotify.Mailer {
	return func(ctx context.Context, owner int64, title, body string, files []mailer.Attachment) (string, error) {
		config, ok, err := s.loadMailConfig(ctx)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("%w：網站的寄信服務尚未啟用", pinenotify.ErrUndeliverable)
		}
		var email *string
		var name string
		var verified *time.Time
		err = s.S.DB.QueryRow(ctx, `SELECT email,display_name,email_verified_at FROM users WHERE id=$1 AND status='active'`, owner).Scan(&email, &name, &verified)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", fmt.Errorf("%w：通知的帳號已停用", pinenotify.ErrUndeliverable)
		}
		if err != nil {
			return "", err
		}
		if email == nil || *email == "" || verified == nil {
			return "", fmt.Errorf("%w：帳號沒有已驗證的 Email", pinenotify.ErrUndeliverable)
		}
		message, err := mailer.Render(mailer.TemplateData{Template: "pine_notify", To: *email, Name: name, Title: title, Body: body})
		if err != nil {
			return "", err
		}
		message.Attachments = files
		send := s.MailSender
		if send == nil {
			send = mailer.Send
		}
		if err = send(ctx, config, message); err != nil {
			return "", err
		}
		return *email, nil
	}
}

// DispositionMailer sends the evening's 處置股 news of a member's watchlist
// stocks to the member's verified address, as PineNotifyMailer does.
func (s *Server) DispositionMailer() jobs.MemberMailer {
	return func(ctx context.Context, owner int64, title, body string) (string, error) {
		config, ok, err := s.loadMailConfig(ctx)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("%w：網站的寄信服務尚未啟用", jobs.ErrMailUndeliverable)
		}
		var email *string
		var name string
		var verified *time.Time
		err = s.S.DB.QueryRow(ctx, `SELECT email,display_name,email_verified_at FROM users WHERE id=$1 AND status='active'`, owner).Scan(&email, &name, &verified)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", fmt.Errorf("%w：帳號已停用", jobs.ErrMailUndeliverable)
		}
		if err != nil {
			return "", err
		}
		if email == nil || *email == "" || verified == nil {
			return "", fmt.Errorf("%w：帳號沒有已驗證的 Email", jobs.ErrMailUndeliverable)
		}
		message, err := mailer.Render(mailer.TemplateData{Template: "disposition_notify", To: *email, Name: name, Title: title, Body: body})
		if err != nil {
			return "", err
		}
		send := s.MailSender
		if send == nil {
			send = mailer.Send
		}
		if err = send(ctx, config, message); err != nil {
			return "", err
		}
		return *email, nil
	}
}
