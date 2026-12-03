package security

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"net/url"
	"strings"
	"time"
)

func OTPSecret() (string, error) {
	b := make([]byte, 20)
	if _, e := rand.Read(b); e != nil {
		return "", e
	}
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b), nil
}
func hotp(secret string, step int64, digits int) (string, error) {
	key, e := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(secret)
	if e != nil || len(key) < 20 {
		return "", fmt.Errorf("invalid OTP secret")
	}
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(step))
	mac := hmac.New(sha1.New, key)
	mac.Write(counter[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 15
	value := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	modulus := uint32(1)
	for i := 0; i < digits; i++ {
		modulus *= 10
	}
	return fmt.Sprintf("%0*d", digits, value%modulus), nil
}
func TOTP(secret string, at time.Time) (string, error) { return hotp(secret, at.Unix()/30, 6) }
func VerifyTOTP(secret, code string, at time.Time, last int64) (int64, bool) {
	if len(code) != 6 {
		return 0, false
	}
	for _, c := range code {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	current := at.Unix() / 30
	for _, offset := range []int64{0, -1, 1} {
		step := current + offset
		if step <= last || step < 0 {
			continue
		}
		expected, e := hotp(secret, step, 6)
		if e == nil && subtle.ConstantTimeCompare([]byte(code), []byte(expected)) == 1 {
			return step, true
		}
	}
	return 0, false
}
func OTPURI(secret, username string) string {
	q := url.Values{"secret": {secret}, "issuer": {"暮盤"}, "algorithm": {"SHA1"}, "digits": {"6"}, "period": {"30"}}
	return "otpauth://totp/" + url.PathEscape("暮盤:"+username) + "?" + q.Encode()
}
func RecoveryCodes() ([]string, error) {
	codes := make([]string, 10)
	for i := range codes {
		b := make([]byte, 16)
		if _, e := rand.Read(b); e != nil {
			return nil, e
		}
		raw := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b)
		codes[i] = raw[:6] + "-" + raw[6:12] + "-" + raw[12:18] + "-" + raw[18:]
	}
	return codes, nil
}
func RecoveryHash(code string) string {
	return Hash(strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(code), "-", "")))
}
