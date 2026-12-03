package security

import (
	"path/filepath"
	"testing"
)

func TestPasswordAndVault(t *testing.T) {
	h, e := Password("a-long-local-password")
	if e != nil {
		t.Fatal(e)
	}
	if !Verify("a-long-local-password", h) || Verify("incorrect-password", h) {
		t.Fatal("password verification")
	}
	path := filepath.Join(t.TempDir(), "master.key")
	a, e := OpenVault(path)
	if e != nil {
		t.Fatal(e)
	}
	enc, e := a.Encrypt("private-api-key")
	if e != nil {
		t.Fatal(e)
	}
	b, e := OpenVault(path)
	if e != nil {
		t.Fatal(e)
	}
	plain, e := b.Decrypt(enc)
	if e != nil || plain != "private-api-key" {
		t.Fatal("restart cannot decrypt")
	}
	other, _ := OpenVault(filepath.Join(t.TempDir(), "master.key"))
	if _, e = other.Decrypt(enc); e == nil {
		t.Fatal("wrong key must fail")
	}
}
