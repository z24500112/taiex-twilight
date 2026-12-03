package security

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"golang.org/x/crypto/argon2"
	"os"
	"path/filepath"
	"strings"
)

func Random(n int) string {
	b := make([]byte, n)
	if _, e := rand.Read(b); e != nil {
		panic(e)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
func Hash(s string) string { b := sha256.Sum256([]byte(s)); return hex.EncodeToString(b[:]) }
func Password(p string) (string, error) {
	if len(p) < 12 || len(p) > 256 {
		return "", fmt.Errorf("密碼需為 12～256 字元")
	}
	salt := make([]byte, 16)
	if _, e := rand.Read(salt); e != nil {
		return "", e
	}
	key := argon2.IDKey([]byte(p), salt, 2, 64*1024, 2, 32)
	return "argon2id$" + base64.RawStdEncoding.EncodeToString(salt) + "$" + base64.RawStdEncoding.EncodeToString(key), nil
}
func Verify(p, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 3 || parts[0] != "argon2id" || len(p) > 256 {
		return false
	}
	salt, e := base64.RawStdEncoding.DecodeString(parts[1])
	if e != nil || len(salt) != 16 {
		return false
	}
	expected, e := base64.RawStdEncoding.DecodeString(parts[2])
	if e != nil || len(expected) != 32 {
		return false
	}
	key := argon2.IDKey([]byte(p), salt, 2, 64*1024, 2, 32)
	return subtle.ConstantTimeCompare(key, expected) == 1
}

type Vault struct{ aead cipher.AEAD }

func OpenVault(path string) (*Vault, error) {
	if e := os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		return nil, e
	}
	b, e := os.ReadFile(path)
	if os.IsNotExist(e) {
		b = make([]byte, 32)
		if _, e = rand.Read(b); e != nil {
			return nil, e
		}
		f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if os.IsExist(err) {
			b, e = os.ReadFile(path)
		} else if err != nil {
			return nil, err
		} else {
			_, e = f.Write(b)
			f.Close()
		}
	}
	if e != nil {
		return nil, e
	}
	if len(b) != 32 {
		return nil, fmt.Errorf("invalid master key length")
	}
	block, e := aes.NewCipher(b)
	if e != nil {
		return nil, e
	}
	a, e := cipher.NewGCM(block)
	return &Vault{a}, e
}
func (v *Vault) Encrypt(s string) (string, error) {
	return v.EncryptFor(s, "finmind:v1")
}

// EncryptFor binds a ciphertext to its purpose and owner; existing provider data keeps its original AAD.
func (v *Vault) EncryptFor(s, purpose string) (string, error) {
	if s == "" {
		return "", nil
	}
	n := make([]byte, v.aead.NonceSize())
	if _, e := rand.Read(n); e != nil {
		return "", e
	}
	return base64.StdEncoding.EncodeToString(v.aead.Seal(n, n, []byte(s), []byte(purpose))), nil
}
func (v *Vault) Decrypt(s string) (string, error) {
	return v.DecryptFor(s, "finmind:v1")
}
func (v *Vault) DecryptFor(s, purpose string) (string, error) {
	if s == "" {
		return "", nil
	}
	b, e := base64.StdEncoding.DecodeString(s)
	if e != nil {
		return "", e
	}
	n := v.aead.NonceSize()
	if len(b) < n {
		return "", fmt.Errorf("invalid encrypted token")
	}
	p, e := v.aead.Open(nil, b[:n], b[n:], []byte(purpose))
	return string(p), e
}
