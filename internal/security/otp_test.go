package security

import (
	"encoding/base32"
	"path/filepath"
	"testing"
	"time"
)

func TestTOTPStandardVectorsAndBoundaries(t *testing.T) {
	secret := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString([]byte("12345678901234567890"))
	for _, v := range []struct {
		at   int64
		want string
	}{{59, "94287082"}, {1111111109, "07081804"}, {1111111111, "14050471"}, {1234567890, "89005924"}, {2000000000, "69279037"}, {20000000000, "65353130"}} {
		got, e := hotp(secret, v.at/30, 8)
		if e != nil || got != v.want {
			t.Fatalf("RFC 6238 vector %d failed", v.at)
		}
		six, e := TOTP(secret, time.Unix(v.at, 0))
		if e != nil || six != v.want[2:] {
			t.Fatalf("six digit truncation %d", v.at)
		}
		if step, ok := VerifyTOTP(secret, six, time.Unix(v.at, 0), -1); !ok || step != v.at/30 {
			t.Fatal("valid code rejected")
		}
		if _, ok := VerifyTOTP(secret, six, time.Unix(v.at, 0), v.at/30); ok {
			t.Fatal("replay accepted")
		}
	}
	at := time.Unix(1234567890, 0)
	for _, offset := range []int64{-1, 0, 1} {
		code, _ := TOTP(secret, at.Add(time.Duration(offset)*30*time.Second))
		if _, ok := VerifyTOTP(secret, code, at, -1); !ok {
			t.Fatal("clock skew")
		}
	}
	code, _ := TOTP(secret, at.Add(-60*time.Second))
	if _, ok := VerifyTOTP(secret, code, at, -1); ok {
		t.Fatal("expired accepted")
	}
	for _, bad := range []string{"", "12345", "1234567", "abcdef", "１２３４５６", " 12345"} {
		if _, ok := VerifyTOTP(secret, bad, at, -1); ok {
			t.Fatal("invalid accepted")
		}
	}
	// Search deterministic fixture for a leading-zero code, then verify it as a string.
	for step := int64(1); step < 1000; step++ {
		c, _ := TOTP(secret, time.Unix(step*30, 0))
		if c[0] == '0' {
			if _, ok := VerifyTOTP(secret, c, time.Unix(step*30, 0), -1); !ok {
				t.Fatal("leading zero lost")
			}
			return
		}
	}
	t.Fatal("no leading-zero fixture")
}
func TestOTPSecretsRecoveryAndVaultSeparation(t *testing.T) {
	a, _ := OTPSecret()
	b, _ := OTPSecret()
	if a == b || len(a) != 32 {
		t.Fatal("secret generation")
	}
	codes, e := RecoveryCodes()
	if e != nil || len(codes) != 10 {
		t.Fatal("backup generation")
	}
	seen := map[string]bool{}
	for _, c := range codes {
		h := RecoveryHash(c)
		if seen[h] || len(h) != 64 {
			t.Fatal("backup entropy/uniqueness")
		}
		seen[h] = true
	}
	vault, e := OpenVault(filepath.Join(t.TempDir(), "key"))
	if e != nil {
		t.Fatal(e)
	}
	enc, e := vault.EncryptFor(a, "otp:v1:user:1")
	if e != nil {
		t.Fatal(e)
	}
	if plain, e := vault.DecryptFor(enc, "otp:v1:user:1"); e != nil || plain != a {
		t.Fatal("decrypt")
	}
	if _, e := vault.DecryptFor(enc, "otp:v1:user:2"); e == nil {
		t.Fatal("cross-user secret substitution")
	}
	if _, e := vault.Decrypt(enc); e == nil {
		t.Fatal("provider purpose substitution")
	}
}
