// mail-config is a host-operator setup tool. Secrets enter through stdin only.
// Cloudflare SDK checks are read-only; it never edits remote DNS or domain settings.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/cloudflare/cloudflare-go/v7/email_sending"
	"github.com/cloudflare/cloudflare-go/v7/option"
	"github.com/cloudflare/cloudflare-go/v7/user"
	"github.com/cloudflare/cloudflare-go/v7/zones"
	"io"
	"net/http"
	"net/mail"
	"os"
	"strings"
	"time"
	"twstock/internal/mailer"
	"twstock/internal/security"
	"twstock/internal/store"
)

type input struct {
	Token string `json:"token"`
	From  string `json:"from"`
	Name  string `json:"name"`
	To    string `json:"to"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	save := flag.Bool("save", false, "encrypt and save SMTP settings in the application database")
	sendTest := flag.Bool("send-test", false, "send one test message to the explicit stdin recipient and enable on success")
	savedTest := flag.String("send-saved-test", "", "send a preview using saved encrypted settings to this explicit recipient")
	kind := flag.String("template", "registration", "registration, email_change or password_reset")
	flag.Parse()
	if *savedTest != "" {
		return sendSavedPreview(*savedTest, *kind)
	}
	var b input
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 8192)).Decode(&b); err != nil {
		return fmt.Errorf("invalid JSON input")
	}
	b.Token = strings.TrimSpace(b.Token)
	b.From = strings.TrimSpace(b.From)
	b.To = strings.TrimSpace(b.To)
	if b.Token == "" || len(b.Token) > 4096 {
		return fmt.Errorf("missing or invalid token")
	}
	for _, addr := range []string{b.From, b.To} {
		if addr == "" {
			continue
		}
		parsed, err := mail.ParseAddress(addr)
		if err != nil || parsed.Address != addr || strings.ContainsAny(addr, "\r\n") {
			return fmt.Errorf("invalid email address")
		}
	}
	if b.From == "" || *sendTest && (!*save || b.To == "") {
		return fmt.Errorf("from is required; send-test requires save and explicit to")
	}
	if b.Name == "" {
		b.Name = "暮盤"
	}
	if len(b.Name) > 240 || strings.ContainsAny(b.Name, "\r\n") {
		return fmt.Errorf("invalid sender name")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	opts := []option.RequestOption{option.WithBaseURL("https://api.cloudflare.com/client/v4/"), option.WithAPIToken(b.Token), option.WithMaxRetries(0), option.WithHTTPClient(&http.Client{Timeout: 15 * time.Second})}
	report := map[string]any{"sdk": "cloudflare-go/v7 v7.14.0", "token_status": "unverified", "domain_check": "unavailable"}
	token, err := user.NewTokenService(opts...).Verify(ctx)
	if err == nil {
		report["token_status"] = string(token.Status)
	}
	_, domain, _ := strings.Cut(b.From, "@")
	query := zones.ZoneListParams{}
	query.Name.Value = domain
	query.Name.Present = true
	listed, err := zones.NewZoneService(opts...).List(ctx, query)
	if err == nil && len(listed.Result) == 1 {
		params := email_sending.SubdomainListParams{}
		params.ZoneID.Value = listed.Result[0].ID
		params.ZoneID.Present = true
		sending, e := email_sending.NewSubdomainService(opts...).List(ctx, params)
		if e == nil {
			report["domain_check"] = "not_onboarded"
			for _, d := range sending.Result {
				if strings.EqualFold(d.Name, domain) && d.Enabled {
					report["domain_check"] = "enabled"
				}
			}
		}
	}
	json.NewEncoder(os.Stdout).Encode(report)
	if !*save {
		return nil
	}
	database := os.Getenv("DATABASE_URL")
	if database == "" {
		database = os.Getenv("TEST_DATABASE_URL")
	}
	if database == "" {
		return fmt.Errorf("database not configured")
	}
	s, err := store.Open(ctx, database)
	if err != nil {
		return fmt.Errorf("cannot open application database")
	}
	defer s.DB.Close()
	keyPath := os.Getenv("MAIL_MASTER_KEY")
	if keyPath == "" {
		keyPath = "/var/lib/twstock/master.key"
	}
	// Refuse to generate a replacement key if the intended existing key was not mounted.
	if _, err = os.Stat(keyPath); err != nil {
		return fmt.Errorf("existing master key not accessible")
	}
	vault, err := security.OpenVault(keyPath)
	if err != nil {
		return fmt.Errorf("cannot open existing master key")
	}
	encrypted, err := vault.EncryptFor(b.Token, "smtp:v1:cloudflare")
	if err != nil {
		return fmt.Errorf("token encryption failed")
	}
	if _, err = s.DB.Exec(ctx, `UPDATE mail_settings SET enabled=false,from_email=$1,from_name=$2,token_encrypted=$3,updated_at=now(),last_test_at=NULL,last_test_ok=NULL WHERE id=1`, b.From, b.Name, encrypted); err != nil {
		return fmt.Errorf("cannot save mail settings")
	}
	if _, err = s.DB.Exec(ctx, `INSERT INTO member_audit(user_id,action,reason) SELECT id,'mail_settings','主機維運：依帳戶本人提供的資訊更新寄信設定' FROM users WHERE role='admin' AND status='active' ORDER BY id LIMIT 1`); err != nil {
		return fmt.Errorf("cannot save configuration audit")
	}
	fmt.Println("SMTP settings saved with encrypted token; sending remains disabled until test succeeds.")
	if !*sendTest {
		return nil
	}
	message, renderErr := mailer.Render(mailer.TemplateData{Template: *kind, To: b.To, Preview: true})
	if renderErr != nil {
		return renderErr
	}
	err = mailer.Send(ctx, mailer.Config{Token: b.Token, FromEmail: b.From, FromName: b.Name}, message)
	ok := err == nil
	if _, dbErr := s.DB.Exec(ctx, `UPDATE mail_settings SET enabled=$1,last_test_ok=$1,last_test_at=now(),updated_at=now() WHERE id=1`, ok); dbErr != nil {
		return fmt.Errorf("cannot record submission result; check settings before retrying")
	}
	if err != nil {
		safe := strings.ReplaceAll(err.Error(), b.Token, "[redacted]")
		if len(safe) > 350 {
			safe = safe[:350]
		}
		return fmt.Errorf("SMTP test failed; sending disabled: %s", safe)
	}
	fmt.Println("SMTP accepted one test email; registration sending enabled. Inbox receipt still needs recipient confirmation.")
	return nil
}
