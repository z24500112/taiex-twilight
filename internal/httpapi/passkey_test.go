package httpapi

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-webauthn/webauthn/protocol/webauthncbor"

	"twstock/internal/mailer"
	"twstock/internal/notify"
	"twstock/internal/security"
)

// testKey is a device that keeps one passkey.
type testKey struct {
	t          *testing.T
	key        *ecdsa.PrivateKey
	id, handle []byte
	host       string
	// origin is where it believes to be, and count what it counts.
	origin string
	count  uint32
	// noCheck: it did not check who was there.
	noCheck bool
	aaguid  []byte
}

const b64len = 32

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
func unb64(t *testing.T, v any) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(v.(string))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func newTestKey(t *testing.T, origin string) *testKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	id := make([]byte, b64len)
	rand.Read(id)
	u, _ := url.Parse(origin)
	return &testKey{t: t, key: key, id: id, host: u.Hostname(), origin: origin, aaguid: make([]byte, 16)}
}

func (k *testKey) client(kind, challenge string) []byte {
	b, _ := json.Marshal(map[string]any{"type": kind, "challenge": challenge, "origin": k.origin, "crossOrigin": false})
	return b
}

func (k *testKey) data(flags byte) []byte {
	host := sha256.Sum256([]byte(k.host))
	if !k.noCheck {
		flags |= 4
	}
	// Here, and kept by a password manager that has copies of it.
	out := append(host[:], flags|1|8|16)
	return binary.BigEndian.AppendUint32(out, k.count)
}

func (k *testKey) create(options map[string]any) map[string]any {
	k.t.Helper()
	k.handle = unb64(k.t, options["user"].(map[string]any)["id"])
	public, err := k.key.PublicKey.Bytes()
	if err != nil {
		k.t.Fatal(err)
	}
	cose, err := webauthncbor.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: public[1:33], -3: public[33:]})
	if err != nil {
		k.t.Fatal(err)
	}
	data := append(k.data(64), k.aaguid...)
	data = binary.BigEndian.AppendUint16(data, uint16(len(k.id)))
	data = append(append(data, k.id...), cose...)
	object, err := webauthncbor.Marshal(map[string]any{"fmt": "none", "attStmt": map[string]any{}, "authData": data})
	if err != nil {
		k.t.Fatal(err)
	}
	return map[string]any{"id": b64(k.id), "rawId": b64(k.id), "type": "public-key", "clientExtensionResults": map[string]any{}, "authenticatorAttachment": "platform",
		"response": map[string]any{"clientDataJSON": b64(k.client("webauthn.create", options["challenge"].(string))), "attestationObject": b64(object), "transports": []string{"internal", "hybrid"}}}
}

func (k *testKey) get(options map[string]any) map[string]any {
	k.t.Helper()
	data, client := k.data(0), k.client("webauthn.get", options["challenge"].(string))
	hash := sha256.Sum256(client)
	digest := sha256.Sum256(append(append([]byte{}, data...), hash[:]...))
	signature, err := ecdsa.SignASN1(rand.Reader, k.key, digest[:])
	if err != nil {
		k.t.Fatal(err)
	}
	return map[string]any{"id": b64(k.id), "rawId": b64(k.id), "type": "public-key", "clientExtensionResults": map[string]any{},
		"response": map[string]any{"clientDataJSON": b64(client), "authenticatorData": b64(data), "signature": b64(signature), "userHandle": b64(k.handle)}}
}

// passkeyFixture is a site at localhost, which may have passkeys, with an
// administrator who signed in with the password and a code.
type passkeyFixture struct {
	*testing.T
	app    *Server
	base   string
	clock  *atomic.Int64
	admin  *otpTestClient
	secret string
}

const passkeyPassword = "CorrectHorse!Passkey"

func newPasskeyFixture(t *testing.T) *passkeyFixture {
	t.Helper()
	app, srv, clock := newOTPTestServer(t)
	f := &passkeyFixture{T: t, app: app, base: strings.Replace(srv.URL, "127.0.0.1", "localhost", 1), clock: clock, admin: newOTPTestClient()}
	_, first := otpHTTP(t, f.admin, f.base, "POST", "/auth/setup", map[string]any{"username": "keys_admin", "password": passkeyPassword})
	f.secret = first["secret"].(string)
	f.ok(f.admin, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": f.code(f.secret)})
	return f
}

// code is one that was not used yet.
func (f *passkeyFixture) code(secret string) string {
	code, _ := security.TOTP(secret, time.Unix(f.clock.Add(30), 0))
	return code
}

func (f *passkeyFixture) call(want int, c *otpTestClient, method, path string, body any) map[string]any {
	f.Helper()
	status, out := otpHTTP(f.T, c, f.base, method, path, body)
	if status != want {
		f.Fatalf("%s %s: %d %v, want %d", method, path, status, out["error"], want)
	}
	return out
}
func (f *passkeyFixture) ok(c *otpTestClient, method, path string, body any) map[string]any {
	f.Helper()
	return f.call(200, c, method, path, body)
}
func (f *passkeyFixture) sql(q string, args ...any) {
	f.Helper()
	if _, err := f.app.S.DB.Exec(context.Background(), q, args...); err != nil {
		f.Fatal(err)
	}
}
func (f *passkeyFixture) one(q string, args ...any) (n int64) {
	f.Helper()
	if err := f.app.S.DB.QueryRow(context.Background(), q, args...).Scan(&n); err != nil {
		f.Fatal(err)
	}
	return n
}

// member is another account, with an authenticator of its own.
func (f *passkeyFixture) member(name string) (*otpTestClient, string) {
	f.Helper()
	hash, err := security.Password(passkeyPassword)
	if err != nil {
		f.Fatal(err)
	}
	f.sql(`INSERT INTO users(username,display_name,password_hash,status) VALUES($1,$1,$2,'active')`, name, hash)
	c := newOTPTestClient()
	first := f.call(202, c, "POST", "/auth/login", map[string]any{"username": name, "password": passkeyPassword})
	secret := first["secret"].(string)
	f.ok(c, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": f.code(secret)})
	return c, secret
}

func (f *passkeyFixture) add(c *otpTestClient) (*testKey, int64) {
	f.Helper()
	k := newTestKey(f.T, f.base)
	asked := f.ok(c, "POST", "/auth/passkeys/options", map[string]any{})
	made := f.call(201, c, "POST", "/auth/passkeys", map[string]any{"credential": k.create(asked["options"].(map[string]any))})
	return k, int64(made["id"].(float64))
}

func (f *passkeyFixture) ask() map[string]any {
	f.Helper()
	return f.ok(newOTPTestClient(), "POST", "/auth/passkey/login/options", map[string]any{})["options"].(map[string]any)
}

func (f *passkeyFixture) signIn(want int, k *testKey) (*otpTestClient, map[string]any) {
	f.Helper()
	c := newOTPTestClient()
	return c, f.call(want, c, "POST", "/auth/passkey/login", map[string]any{"credential": k.get(f.ask())})
}

func (f *passkeyFixture) confirm(c *otpTestClient, k *testKey) map[string]any {
	f.Helper()
	return k.get(f.ok(c, "POST", "/auth/passkey/confirm/options", map[string]any{})["options"].(map[string]any))
}

func TestPasskeys(t *testing.T) {
	f := newPasskeyFixture(t)
	if status := f.ok(newOTPTestClient(), "GET", "/auth/status", nil); status["passkeys"] != true || status["passkeys_at"] != "" {
		t.Fatal(status)
	}
	list := f.ok(f.admin, "GET", "/auth/passkeys", nil)
	if list["available"] != true || list["fresh"] != true || list["hint_off"] != false || len(list["items"].([]any)) != 0 || list["accepted"] != nil {
		t.Fatal(list)
	}
	options := f.ok(f.admin, "POST", "/auth/passkeys/options", map[string]any{})["options"].(map[string]any)
	chosen := options["authenticatorSelection"].(map[string]any)
	if options["rp"].(map[string]any)["id"] != "localhost" || chosen["residentKey"] != "required" || chosen["userVerification"] != "required" || options["attestation"] != "none" {
		t.Fatal(options)
	}
	if name := string(unb64(t, options["user"].(map[string]any)["id"])); strings.Contains(name, "keys_admin") {
		t.Fatal("the device is told who the member is")
	}

	f.sql(`UPDATE users SET email='keys@example.com',email_verified_at=now() WHERE username='keys_admin'`)
	k, id := f.add(f.admin)
	list = f.ok(f.admin, "GET", "/auth/passkeys", nil)
	item := list["items"].([]any)[0].(map[string]any)
	if item["name"] != "通行密鑰 1" || item["synced"] != true || item["current"] != false || item["last_used_at"] != nil || item["credential_id"] != nil {
		t.Fatal(item)
	}
	if accepted := list["accepted"].(map[string]any); accepted["rpId"] != "localhost" || accepted["userId"] != b64(k.handle) || accepted["allAcceptedCredentialIds"].([]any)[0] != b64(k.id) {
		t.Fatal(accepted)
	}

	// It opens the account by itself, as often as it is asked.
	c, in := f.signIn(200, k)
	if in["step"] != "authenticated" || in["passkey"] != true || in["user"].(map[string]any)["username"] != "keys_admin" {
		t.Fatal(in)
	}
	f.ok(c, "GET", "/auth/me", nil)
	f.ok(c, "PUT", "/auth/profile", map[string]any{"display_name": "王小明"})
	item = f.ok(c, "GET", "/auth/passkeys", nil)["items"].([]any)[0].(map[string]any)
	if item["current"] != true || item["last_used_at"] == nil {
		t.Fatal(item)
	}
	other, _ := f.signIn(200, k)

	// The name is the member's to give.
	path := fmt.Sprintf("/auth/passkeys/%d", id)
	f.ok(c, "PUT", path, map[string]any{"name": " 我的手機 "})
	f.call(400, c, "PUT", path, map[string]any{"name": "  "})
	f.call(400, c, "PUT", path, map[string]any{"name": strings.Repeat("名", 41)})

	// Taken away, it ends the sign-ins made with it but the one in use.
	removed := f.ok(c, "DELETE", path, nil)
	if removed["signed_out"] != float64(1) {
		t.Fatal(removed)
	}
	f.ok(c, "GET", "/auth/me", nil)
	f.ok(f.admin, "GET", "/auth/me", nil)
	f.call(401, other, "GET", "/auth/me", nil)
	f.call(404, c, "DELETE", path, nil)
	if _, out := f.signIn(401, k); out["code"] != passkeyUnknown {
		t.Fatal(out)
	}

	// The member was told of both, once each, by mail and by what 通知設定 reaches.
	var mails []mailer.Message
	f.app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error { mails = append(mails, m); return nil }
	token, _ := f.app.Vault.EncryptFor("fixture-only-token", mailPurpose)
	f.sql(`UPDATE mail_settings SET enabled=true,from_email='sender@example.com',token_encrypted=$1`, token)
	for range 4 {
		if _, err := f.app.ProcessAccountMail(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(mails) != 2 || mails[0].Subject != "暮盤｜你的暮盤帳號新增了一把通行密鑰" || mails[1].Subject != "暮盤｜你的暮盤帳號移除了一把通行密鑰" ||
		!strings.Contains(mails[0].Text, "名稱：通行密鑰 1") || !strings.Contains(mails[1].Text, "名稱：我的手機") || !strings.Contains(mails[1].Text, "通行密鑰新增或移除時，暮盤都會寄信通知你") {
		t.Fatalf("%+v", mails)
	}
	stages := []string{}
	for range 2 {
		if err := notify.AINotices(t.Context(), f.app.S, func(_ context.Context, d notify.Delivery) (notify.Delivery, error) {
			stages = append(stages, d.Task.Kind+" "+d.Task.Stage)
			return d, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if fmt.Sprint(stages) != "[passkey connected passkey removed]" {
		t.Fatal(stages)
	}

	// 「不再提醒」.
	f.ok(c, "PUT", "/auth/passkeys/hint", map[string]any{"off": true})
	if f.ok(c, "GET", "/auth/passkeys", nil)["hint_off"] != true {
		t.Fatal("hint")
	}
}

func TestPasskeyRefusals(t *testing.T) {
	f := newPasskeyFixture(t)
	c, _ := f.member("keys_member")
	k, _ := f.add(c)
	login := func(want int, credential map[string]any) map[string]any {
		t.Helper()
		out := f.call(want, newOTPTestClient(), "POST", "/auth/passkey/login", map[string]any{"credential": credential})
		if out["csrf"] != nil {
			t.Fatal(out)
		}
		return out
	}

	// An answer counts once.
	answer := k.get(f.ask())
	f.call(200, newOTPTestClient(), "POST", "/auth/passkey/login", map[string]any{"credential": answer})
	login(400, answer)
	// Not after its time, and not to what was never asked.
	late := k.get(f.ask())
	f.sql(`UPDATE passkey_challenges SET expires_at=now()-interval '1 second'`)
	login(400, late)
	login(400, k.get(map[string]any{"challenge": b64(make([]byte, 32))}))
	login(400, map[string]any{"id": "x"})

	// A false site, another site's passkey, and a device that did not check.
	false1 := *k
	false1.origin = "https://localhost.example"
	login(401, false1.get(f.ask()))
	false1 = *k
	false1.host = "stock.example"
	login(401, false1.get(f.ask()))
	false1 = *k
	false1.noCheck = true
	login(401, false1.get(f.ask()))
	// Signed by another key, and a wrong answer uses up what was asked.
	false1 = *k
	false1.key = newTestKey(t, f.base).key
	asked := f.ask()
	login(401, false1.get(asked))
	login(400, k.get(asked))
	// Somebody else's name on it.
	false1 = *k
	false1.handle = []byte("somebody else")
	if out := login(401, false1.get(f.ask())); out["code"] != passkeyUnknown {
		t.Fatal(out)
	}

	// What was asked for one thing answers no other.
	f.call(400, c, "POST", "/auth/otp/recovery-codes", map[string]any{"passkey": k.get(f.ask())})
	login(400, f.confirm(c, k))
	// A device that counts and goes back has a copy.
	k.count = 7
	f.signIn(200, k)
	k.count = 7
	f.signIn(403, k)
	k.count = 8
	f.signIn(200, k)
	if n := f.one(`SELECT count(*) FROM member_audit WHERE action='passkey_refused'`); n != 1 {
		t.Fatal(n)
	}
	k.count = 9

	// Who may not come in with the password may not with a passkey.
	// The member is let in again last: what follows is asked of a member in good standing.
	for _, c := range []struct {
		status string
		want   int
	}{{"suspended", 403}, {"pending", 403}, {"rejected", 403}, {"active", 200}} {
		f.sql(`UPDATE users SET status=$1 WHERE username='keys_member'`, c.status)
		k.count++
		f.signIn(c.want, k)
	}
	f.sql(`UPDATE users SET email='x@example.com',email_verification_required=true WHERE username='keys_member'`)
	k.count++
	f.signIn(403, k)
	f.sql(`UPDATE users SET email_verified_at=now() WHERE username='keys_member'`)
	f.sql(`UPDATE users SET otp_status='reset_required' WHERE username='keys_member'`)
	k.count++
	f.signIn(403, k)
	f.sql(`UPDATE users SET otp_status='enabled' WHERE username='keys_member'`)
	k.count++
	c, _ = f.signIn(200, k)

	// Somebody else's passkey is not theirs to name, remove or confirm with.
	id := f.one(`SELECT id FROM passkeys`)
	f.call(404, f.admin, "PUT", fmt.Sprintf("/auth/passkeys/%d", id), map[string]any{"name": "x"})
	f.call(404, f.admin, "DELETE", fmt.Sprintf("/auth/passkeys/%d", id), nil)
	f.call(409, f.admin, "POST", "/auth/passkey/confirm/options", map[string]any{})
	k.count++
	f.call(400, f.admin, "POST", "/auth/otp/recovery-codes", map[string]any{"passkey": f.confirm(c, k)})
	// Nor can the same device be put down for two members.
	asked = f.ok(f.admin, "POST", "/auth/passkeys/options", map[string]any{})["options"].(map[string]any)
	again := *k
	f.call(409, f.admin, "POST", "/auth/passkeys", map[string]any{"credential": again.create(asked)})

	// No more than there is room for.
	f.sql(`INSERT INTO passkeys(user_id,credential_id,public_key,aaguid,backup_eligible,backup_state,name) SELECT user_id,decode(lpad(to_hex(n),4,'0'),'hex'),'x','',true,true,'x' FROM passkeys,generate_series(1,9) n`)
	f.call(409, c, "POST", "/auth/passkeys/options", map[string]any{})
}

// What takes the password and a code takes a passkey as well, which makes up
// for an authenticator that was lost.
func TestPasskeyConfirms(t *testing.T) {
	f := newPasskeyFixture(t)
	c, secret := f.member("keys_member")
	k, _ := f.add(c)
	in, _ := f.signIn(200, k)

	codes := f.ok(in, "POST", "/auth/otp/recovery-codes", map[string]any{"passkey": f.confirm(in, k)})
	if len(codes["recovery_codes"].([]any)) != 10 {
		t.Fatal(codes)
	}
	// An answer given at one sign-in is no good at another.
	f.call(400, c, "POST", "/auth/otp/recovery-codes", map[string]any{"passkey": f.confirm(in, k)})
	// The authenticator again, without a code of the old one.
	replaced := f.call(202, in, "POST", "/auth/otp/replace", map[string]any{"passkey": f.confirm(in, k)})
	f.ok(in, "POST", "/auth/otp/enroll/confirm", map[string]any{"code": f.code(replaced["secret"].(string))})
	f.call(401, c, "GET", "/auth/me", nil)
	c, _ = f.signIn(200, k)

	// Some time after signing in another one takes showing who it is.
	f.sql(`UPDATE sessions SET otp_verified_at=now()-interval '11 minutes' WHERE user_id=(SELECT id FROM users WHERE username='keys_member')`)
	if out := f.call(403, c, "POST", "/auth/passkeys/options", map[string]any{}); out["code"] != passkeyConfirm {
		t.Fatal(out)
	}
	if f.ok(c, "GET", "/auth/passkeys", nil)["fresh"] != false {
		t.Fatal("fresh")
	}
	f.call(400, c, "POST", "/auth/passkeys/options", map[string]any{"password": "wrong", "code": f.code(secret)})
	asked := f.ok(c, "POST", "/auth/passkeys/options", map[string]any{"passkey": f.confirm(c, k)})
	second := newTestKey(t, f.base)
	second.aaguid = []byte{0x08, 0x98, 0x70, 0x58, 0xca, 0xdc, 0x4b, 0x81, 0xb6, 0xe1, 0x30, 0xde, 0x50, 0xdc, 0xbe, 0x96}
	if made := f.call(201, c, "POST", "/auth/passkeys", map[string]any{"credential": second.create(asked["options"].(map[string]any))}); made["name"] != "Windows Hello" {
		t.Fatal(made)
	}
	asked = f.ok(c, "POST", "/auth/passkeys/options", map[string]any{"password": passkeyPassword, "code": f.code(replaced["secret"].(string))})
	if have := asked["options"].(map[string]any)["excludeCredentials"].([]any); len(have) != 2 {
		t.Fatal(have)
	}

	// Wrong answers count with the wrong codes: ten, and that is all for now.
	bad := *k
	bad.noCheck = true
	for f.one(`SELECT count(*) FROM otp_failures`) < 10 {
		f.call(400, c, "POST", "/auth/otp/recovery-codes", map[string]any{"passkey": f.confirm(c, &bad)})
	}
	f.call(429, c, "POST", "/auth/otp/recovery-codes", map[string]any{"passkey": f.confirm(c, k)})

	// A new password leaves them; a new authenticator by an administrator, who
	// can confirm with a passkey too, takes them away.
	f.ok(c, "POST", "/auth/password", map[string]any{"current_password": passkeyPassword, "new_password": passkeyPassword + "2"})
	f.call(401, c, "GET", "/auth/me", nil)
	f.signIn(200, k)
	uid := f.one(`SELECT id FROM users WHERE username='keys_member'`)
	if n := f.ok(f.admin, "GET", "/admin/users?q=keys_member", nil)["items"].([]any)[0].(map[string]any)["passkeys"]; n != float64(2) {
		t.Fatal(n)
	}
	own, _ := f.add(f.admin)
	f.call(201, f.admin, "POST", fmt.Sprintf("/admin/users/%d/otp-reset-link", uid), map[string]any{"reason": "手機遺失", "passkey": f.confirm(f.admin, own)})
	if out := f.call(401, newOTPTestClient(), "POST", "/auth/passkey/login", map[string]any{"credential": k.get(f.ask())}); out["code"] != passkeyUnknown {
		t.Fatal(out)
	}
	if n := f.one(`SELECT count(*) FROM ai_notices WHERE user_id=$1 AND topic='passkey' AND event='removed' AND title LIKE '%2 把%' AND body LIKE '%兩步驟驗證已被重設%'`, uid); n != 1 {
		t.Fatal(n)
	}
	if n := f.one(`SELECT count(*) FROM passkeys WHERE user_id<>$1`, uid); n != 1 {
		t.Fatal("others' were taken away")
	}
}

// Changing the address goes on under a new sign-in of the same passkey.
func TestPasskeyStaysWithEmailChange(t *testing.T) {
	f := newPasskeyFixture(t)
	k, id := f.add(f.admin)
	var code string
	f.app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		_, rest, _ := strings.Cut(m.Text, "驗證碼：")
		code = rest[:6]
		return nil
	}
	token, _ := f.app.Vault.EncryptFor("fixture-only-token", mailPurpose)
	f.sql(`UPDATE mail_settings SET enabled=true,from_email='sender@example.com',token_encrypted=$1`, token)
	c, _ := f.signIn(200, k)
	f.call(202, c, "POST", "/auth/email-change", map[string]any{"email": "new@example.com", "passkey": f.confirm(c, k)})
	f.ok(c, "POST", "/auth/email-change/verify", map[string]any{"code": code})
	f.ok(c, "GET", "/auth/me", nil)
	if n := f.one(`SELECT count(*) FROM sessions WHERE passkey_id=$1`, id); n != 1 {
		t.Fatal(n)
	}
}

// Passkeys belong to one address: the public one.
func TestPasskeyAddress(t *testing.T) {
	f := newPasskeyFixture(t)
	f.app.PublicOrigin, f.app.AdditionalOrigins = "https://stock.example", []string{f.base}
	if status := f.ok(newOTPTestClient(), "GET", "/auth/status", nil); status["passkeys"] != false || status["passkeys_at"] != "https://stock.example" {
		t.Fatal(status)
	}
	f.call(409, newOTPTestClient(), "POST", "/auth/passkey/login/options", map[string]any{})
	f.call(409, f.admin, "POST", "/auth/passkeys/options", map[string]any{})
	if list := f.ok(f.admin, "GET", "/auth/passkeys", nil); list["available"] != false || list["elsewhere"] != "https://stock.example" {
		t.Fatal(list)
	}
	for origin, want := range map[string]string{"https://stock.example": "stock.example", "https://stock.example:8443": "stock.example", "http://localhost:8080": "localhost",
		"http://127.0.0.1:8080": "", "https://127.0.0.1": "", "https://[::1]": "", "http://stock.example": "", "": ""} {
		host, ok := passkeyHost(origin)
		if ok != (want != "") || ok && host != want {
			t.Error(origin, host, ok)
		}
	}
}
