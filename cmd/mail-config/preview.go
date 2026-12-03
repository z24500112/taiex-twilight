package main

import (
	"context"
	"fmt"
	"os"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
	"twstock/internal/store"
)

func sendSavedPreview(to, kind string) error {
	if kind != "registration" && kind != "email_change" && kind != "password_reset" {
		return fmt.Errorf("invalid template")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	database := os.Getenv("DATABASE_URL")
	if database == "" {
		database = os.Getenv("TEST_DATABASE_URL")
	}
	s, e := store.Open(ctx, database)
	if e != nil {
		return fmt.Errorf("cannot open application database")
	}
	defer s.DB.Close()
	path := os.Getenv("MAIL_MASTER_KEY")
	if path == "" {
		path = "/var/lib/twstock/master.key"
	}
	if _, e = os.Stat(path); e != nil {
		return fmt.Errorf("existing master key not accessible")
	}
	vault, e := security.OpenVault(path)
	if e != nil {
		return fmt.Errorf("cannot open master key")
	}
	var config mailer.Config
	var encrypted string
	var enabled bool
	if e = s.DB.QueryRow(ctx, `SELECT enabled,from_email,from_name,token_encrypted FROM mail_settings WHERE id=1`).Scan(&enabled, &config.FromEmail, &config.FromName, &encrypted); e != nil || !enabled {
		return fmt.Errorf("mail settings unavailable or disabled")
	}
	config.Token, e = vault.DecryptFor(encrypted, "smtp:v1:cloudflare")
	if e != nil {
		return fmt.Errorf("cannot decrypt saved setting")
	}
	m, e := mailer.Render(mailer.TemplateData{Template: kind, To: to, Preview: true})
	if e != nil {
		return e
	}
	e = mailer.Send(ctx, config, m)
	_, dbErr := s.DB.Exec(ctx, `UPDATE mail_settings SET last_test_at=now(),last_test_ok=$1 WHERE id=1`, e == nil)
	if e != nil {
		return fmt.Errorf("SMTP did not accept the preview; check mail settings")
	}
	if dbErr != nil {
		return fmt.Errorf("SMTP accepted; result recording failed; do not retry automatically")
	}
	fmt.Println("SMTP accepted one branded template preview (" + kind + "); inbox rendering awaits recipient confirmation.")
	return nil
}
