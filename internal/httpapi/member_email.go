package httpapi

import (
	"net/mail"
	"strings"
)

// Contact addresses are syntax checked only. Never use them as proof of identity.
func normalizeMemberEmail(raw string) (string, bool) {
	email := strings.TrimSpace(raw)
	if email == "" || len(email) > 254 {
		return "", false
	}
	for _, c := range email {
		if c <= 32 || c >= 127 {
			return "", false
		}
	}
	address, err := mail.ParseAddress(email)
	if err != nil || address.Name != "" || address.Address != email {
		return "", false
	}
	local, domain, ok := strings.Cut(email, "@")
	if !ok || len(local) > 64 || strings.ContainsAny(local, "\"\\") {
		return "", false
	}
	labels := strings.Split(domain, ".")
	if len(labels) < 2 {
		return "", false
	}
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return "", false
		}
		for _, c := range label {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-') {
				return "", false
			}
		}
	}
	return local + "@" + strings.ToLower(domain), true
}
