package httpapi

import (
	"context"
	"strings"
	"testing"
)

func TestNormalizeMemberEmail(t *testing.T) {
	for _, tc := range []struct{ input, want string }{
		{" researcher+notes@EXAMPLE.COM ", "researcher+notes@example.com"},
		{"Name.Last@dept.example.com", "Name.Last@dept.example.com"},
		{"", ""}, {"   ", ""}, {"missing-at", ""}, {"a@localhost", ""},
		{"a@-example.com", ""}, {"a@example-.com", ""}, {"a@example..com", ""},
		{"a..b@example.com", ""}, {".a@example.com", ""},
		{"Name <a@example.com>", ""}, {"a@example.com,b@example.com", ""},
		{"a@example.com\r\nBcc:b@example.com", ""}, {"a b@example.com", ""},
		{strings.Repeat("a", 65) + "@example.com", ""},
		{"a@" + strings.Repeat("a", 64) + ".com", ""},
		{strings.Repeat("a", 254) + "@example.com", ""},
	} {
		t.Run(tc.input, func(t *testing.T) {
			got, ok := normalizeMemberEmail(tc.input)
			if got != tc.want || ok != (tc.want != "") {
				t.Fatalf("normalized = %q, valid=%v; want %q", got, ok, tc.want)
			}
		})
	}
}

func TestRegistrationRequiresContactEmail(t *testing.T) {
	app, srv, _ := newOTPTestServer(t)
	client := newOTPTestClient()
	status, _ := otpHTTP(t, client, srv.URL, "POST", "/auth/setup", map[string]any{"username": "email_admin", "password": "test-admin-password-123"})
	if status != 202 {
		t.Fatalf("setup = %d", status)
	}
	var existingEmail *string
	if err := app.S.DB.QueryRow(context.Background(), "SELECT email FROM users WHERE username='email_admin'").Scan(&existingEmail); err != nil || existingEmail != nil {
		t.Fatal("existing account must allow absent email", err)
	}
	body := map[string]any{"username": "email_member", "display_name": "信箱驗收", "password": "member-password-123", "confirm_password": "member-password-123"}
	for _, email := range []any{nil, "", "bad", "Name <a@example.com>", "a@example.com,b@example.com", 123} {
		if email == nil {
			delete(body, "email")
		} else {
			body["email"] = email
		}
		status, _ = otpHTTP(t, client, srv.URL, "POST", "/auth/register", body)
		if status != 400 {
			t.Fatalf("invalid email accepted: status %d", status)
		}
	}
	var count int
	if err := app.S.DB.QueryRow(context.Background(), "SELECT count(*) FROM users").Scan(&count); err != nil || count != 1 {
		t.Fatal("invalid registration wrote account", err)
	}
	body["email"] = " Contact+tag@EXAMPLE.COM "
	status, result := otpHTTP(t, client, srv.URL, "POST", "/auth/register", body)
	if status != 201 || result["status"] != "pending" {
		t.Fatalf("registration = %d", status)
	}
	if _, ok := result["email"]; ok {
		t.Fatal("public registration echoed contact details")
	}
	var savedEmail, accountStatus, otpStatus string
	if err := app.S.DB.QueryRow(context.Background(), "SELECT email,status,otp_status FROM users WHERE username='email_member'").Scan(&savedEmail, &accountStatus, &otpStatus); err != nil {
		t.Fatal(err)
	}
	if savedEmail != "Contact+tag@example.com" || accountStatus != "pending" || otpStatus != "unbound" {
		t.Fatal("registration state incorrect")
	}
	status, _ = otpHTTP(t, client, srv.URL, "POST", "/auth/login", map[string]any{"username": "email_member", "password": "member-password-123"})
	if status != 429 {
		t.Fatal("email resend cooldown was bypassed")
	}
}
