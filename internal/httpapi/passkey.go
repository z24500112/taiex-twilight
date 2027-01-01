package httpapi

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"

	"twstock/internal/security"
	"twstock/internal/store"
)

// 通行密鑰 (user, 2027-01-02). A device that checked its owner, by a
// fingerprint, a face or the screen lock, signs what it is asked to: that is
// both steps of a sign-in at once, and it signs for this site's name only, so
// a false site gets nothing. The password and the authenticator stay as they
// are and stay required; a passkey is one more way in, for an account that has
// them. docs/passkeys.md.

const (
	passkeyLimit = 10
	// passkeyTTL is how long a device may take to answer.
	passkeyTTL = 10 * time.Minute
	// passkeyFresh: somebody who signed in this recently is not asked again
	// who they are before adding one.
	passkeyFresh = 10 * time.Minute

	passkeyUnknown = "passkey_unknown"
	passkeyConfirm = "confirm_required"
)

// passkeyUser is a member as the library asks for one.
type passkeyUser struct {
	id          int64
	handle      []byte
	name, shown string
	keys        []webauthn.Credential
	rows        []int64
}

func (u *passkeyUser) WebAuthnID() []byte                         { return u.handle }
func (u *passkeyUser) WebAuthnName() string                       { return u.name }
func (u *passkeyUser) WebAuthnDisplayName() string                { return u.shown }
func (u *passkeyUser) WebAuthnCredentials() []webauthn.Credential { return u.keys }

// row is the passkey with a credential's id.
func (u *passkeyUser) row(credential []byte) int64 {
	for i, k := range u.keys {
		if bytes.Equal(k.ID, credential) {
			return u.rows[i]
		}
	}
	return 0
}

// passkeys is what checks the devices' answers, or nil at an address that
// cannot have them: a passkey belongs to a name, never to an IP address, and
// to one only, which is the public one (user's decision).
func (s *Server) passkeys(r *http.Request) *webauthn.WebAuthn {
	origin := s.canonicalOrigin(r)
	if origin == "" || origin != s.origin(r) {
		return nil
	}
	host, ok := passkeyHost(origin)
	if !ok {
		return nil
	}
	w, err := webauthn.New(&webauthn.Config{
		RPID: host, RPDisplayName: "暮盤", RPOrigins: []string{origin},
		AttestationPreference: protocol.PreferNoAttestation,
		AuthenticatorSelection: protocol.AuthenticatorSelection{
			ResidentKey: protocol.ResidentKeyRequirementRequired, RequireResidentKey: protocol.ResidentKeyRequired(),
			UserVerification: protocol.VerificationRequired,
		},
		Timeouts: webauthn.TimeoutsConfig{
			Login:        webauthn.TimeoutConfig{Enforce: true, Timeout: passkeyTTL, TimeoutUVD: passkeyTTL},
			Registration: webauthn.TimeoutConfig{Enforce: true, Timeout: passkeyTTL, TimeoutUVD: passkeyTTL},
		},
	})
	if err != nil {
		log.Printf("passkeys: %v", err)
		return nil
	}
	return w
}

// passkeyHost is the name passkeys of an origin belong to. Browsers have them
// over https and, for trying things out, at localhost.
func passkeyHost(origin string) (string, bool) {
	u, err := url.Parse(origin)
	if err != nil {
		return "", false
	}
	host := u.Hostname()
	if host == "" || net.ParseIP(host) != nil {
		return "", false
	}
	return host, u.Scheme == "https" || host == "localhost"
}

// passkeyElsewhere is the address to go to for passkeys, when it is another
// than the one in use.
func (s *Server) passkeyElsewhere(r *http.Request) string {
	origin := s.canonicalOrigin(r)
	if _, ok := passkeyHost(origin); !ok || origin == s.origin(r) {
		return ""
	}
	return origin
}

var errNoPasskeys = otpFail(409, "這個網址不能使用通行密鑰，請改用正式網址")

// loadPasskeyUser reads a member and the passkeys of it; the caller holds the
// member's row, or is about to take it.
func loadPasskeyUser(ctx context.Context, tx pgx.Tx, uid int64) (*passkeyUser, error) {
	u := &passkeyUser{id: uid}
	if err := tx.QueryRow(ctx, `SELECT COALESCE(passkey_user,''),username,display_name FROM users WHERE id=$1 FOR UPDATE`, uid).Scan(&u.handle, &u.name, &u.shown); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT id,credential_id,public_key,sign_count,aaguid,transports,backup_eligible,backup_state FROM passkeys WHERE user_id=$1 ORDER BY id`, uid)
	if err != nil {
		return nil, err
	}
	var id, count int64
	var credential, public, aaguid []byte
	var transports []string
	var eligible, backed bool
	_, err = pgx.ForEachRow(rows, []any{&id, &credential, &public, &count, &aaguid, &transports, &eligible, &backed}, func() error {
		k := webauthn.Credential{ID: bytes.Clone(credential), PublicKey: bytes.Clone(public), AttestationFormat: "none",
			Flags:         webauthn.CredentialFlags{UserPresent: true, UserVerified: true, BackupEligible: eligible, BackupState: backed},
			Authenticator: webauthn.Authenticator{AAGUID: bytes.Clone(aaguid), SignCount: uint32(count)}}
		for _, t := range transports {
			k.Transport = append(k.Transport, protocol.AuthenticatorTransport(t))
		}
		u.keys, u.rows = append(u.keys, k), append(u.rows, id)
		return nil
	})
	return u, err
}

// keepPasskeyChallenge puts down what a device is being asked.
func keepPasskeyChallenge(ctx context.Context, tx pgx.Tx, purpose string, uid *int64, session string, data *webauthn.SessionData) error {
	kept, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM passkey_challenges WHERE expires_at<now()`); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO passkey_challenges(challenge_hash,purpose,user_id,session_hash,session,expires_at) VALUES($1,$2,$3,$4,$5,$6)`,
		security.Hash(data.Challenge), purpose, uid, session, kept, data.Expires)
	return err
}

var errPasskeyExpired = &otpFailure{status: 400, message: "通行密鑰的驗證已過期或已使用，請再試一次", commit: true}

// takePasskeyChallenge takes away what a device was asked, for the one answer
// it gets: a wrong answer uses it up as well, so every failure after this has
// to be committed.
func takePasskeyChallenge(ctx context.Context, tx pgx.Tx, challenge, purpose string, uid *int64, session string) (webauthn.SessionData, error) {
	var data webauthn.SessionData
	var kept []byte
	err := tx.QueryRow(ctx, `DELETE FROM passkey_challenges WHERE challenge_hash=$1 AND purpose=$2 AND user_id IS NOT DISTINCT FROM $3 AND session_hash=$4 AND expires_at>now() RETURNING session`,
		security.Hash(challenge), purpose, uid, session).Scan(&kept)
	if errors.Is(err, pgx.ErrNoRows) {
		return data, errPasskeyExpired
	}
	if err != nil {
		return data, err
	}
	return data, json.Unmarshal(kept, &data)
}

// passkeyRefused notes why an answer was turned down; the member is told only
// that it was.
func passkeyRefused(what string, err error) {
	var p *protocol.Error
	if errors.As(err, &p) {
		log.Printf("passkey %s: %s: %s", what, p.Type, p.Details)
		return
	}
	log.Printf("passkey %s: %v", what, err)
}

// usePasskey notes that one was used. A device that counts its signatures and
// gives an older count has a copy somewhere: that one opens nothing any more.
func usePasskey(ctx context.Context, tx pgx.Tx, uid, row int64, used *webauthn.Credential) error {
	if used.Authenticator.CloneWarning {
		if _, err := tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'passkey_refused','使用次數倒退，可能有複製品')`, uid); err != nil {
			return err
		}
		return &otpFailure{status: 403, message: "這把通行密鑰的使用紀錄不正常，可能被複製，已拒絕使用。請改用密碼登入，並移除這把通行密鑰", commit: true}
	}
	_, err := tx.Exec(ctx, `UPDATE passkeys SET sign_count=$2,backup_state=$3,last_used_at=now() WHERE id=$1`, row, int64(used.Authenticator.SignCount), used.Flags.BackupState)
	return err
}

func (s *Server) passkeyLoginOptions(w http.ResponseWriter, r *http.Request) {
	if s.authIPLimit(r, "passkey-ask", 120) {
		fail(w, 429, "登入嘗試過多，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		at := s.passkeys(r)
		if at == nil {
			return otpResult{}, errNoPasskeys
		}
		ask, data, err := at.BeginDiscoverableLogin()
		if err != nil {
			return otpResult{}, err
		}
		if err = keepPasskeyChallenge(r.Context(), tx, "login", nil, "", data); err != nil {
			return otpResult{}, err
		}
		return otpResult{body: map[string]any{"options": ask.Response, "expires_at": data.Expires}}, nil
	})
}

// passkeyLogin is the whole sign-in: the device says who it is for, and its
// signature that it is the member's and that the member was there.
func (s *Server) passkeyLogin(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Credential json.RawMessage `json:"credential"`
	}
	if !decode(w, r, &b) {
		return
	}
	if s.authIPLimit(r, "passkey", 60) {
		fail(w, 429, "登入嘗試過多，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx := r.Context()
		at := s.passkeys(r)
		if at == nil {
			return otpResult{}, errNoPasskeys
		}
		answer, err := protocol.ParseCredentialRequestResponseBytes(b.Credential)
		if err != nil {
			return otpResult{}, otpFail(400, "通行密鑰的資料不完整，請再試一次")
		}
		data, err := takePasskeyChallenge(ctx, tx, answer.Response.CollectedClientData.Challenge, "login", nil, "")
		if err != nil {
			return otpResult{}, err
		}
		var uid int64
		if err = tx.QueryRow(ctx, `SELECT p.user_id FROM passkeys p JOIN users u ON u.id=p.user_id WHERE p.credential_id=$1 AND u.passkey_user=$2`, []byte(answer.RawID), []byte(answer.Response.UserHandle)).Scan(&uid); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return otpResult{}, &otpFailure{status: 401, message: "這把通行密鑰已經從暮盤移除，請改用密碼登入", commit: true, code: passkeyUnknown}
			}
			return otpResult{}, err
		}
		member, err := loadPasskeyUser(ctx, tx, uid)
		if err != nil {
			return otpResult{}, err
		}
		_, used, err := at.ValidatePasskeyLogin(func(_, _ []byte) (webauthn.User, error) { return member, nil }, data, answer)
		if err != nil {
			passkeyRefused("login", err)
			return otpResult{}, &otpFailure{status: 401, message: "通行密鑰驗證沒有通過，請再試一次或改用密碼登入", commit: true}
		}
		row := member.row(used.ID)
		if err = usePasskey(ctx, tx, uid, row, used); err != nil {
			return otpResult{}, err
		}
		// Who may come in is the same as with the password.
		u, err := loadOTPUser(ctx, tx, uid)
		if err == nil && u.OTPStatus != "enabled" {
			err = otpFail(403, "驗證器尚未綁定，請先用密碼登入完成綁定")
		}
		if err != nil {
			var f *otpFailure
			if errors.As(err, &f) {
				f.commit = true
			}
			return otpResult{}, err
		}
		result, err := issueOTPSession(ctx, tx, u, &row)
		if err != nil {
			return otpResult{}, err
		}
		result.body["passkey"] = true
		return result, nil
	})
}

// passkeyConfirmOptions asks a member who is signed in to show it is still
// them, for what otherwise takes the password and a code.
func (s *Server) passkeyConfirmOptions(w http.ResponseWriter, r *http.Request) {
	if s.limited(r.Context(), fmt.Sprintf("auth:passkey-confirm:%d", user(r).ID), 40, 10*time.Minute) {
		fail(w, 429, "操作過於頻繁，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx, uid := r.Context(), user(r).ID
		at := s.passkeys(r)
		if at == nil {
			return otpResult{}, errNoPasskeys
		}
		member, err := loadPasskeyUser(ctx, tx, uid)
		if err != nil {
			return otpResult{}, err
		}
		if len(member.keys) == 0 {
			return otpResult{}, otpFail(409, "你還沒有設定通行密鑰")
		}
		ask, data, err := at.BeginLogin(member)
		if err != nil {
			return otpResult{}, err
		}
		if err = keepPasskeyChallenge(ctx, tx, "confirm", &uid, sessionHash(r), data); err != nil {
			return otpResult{}, err
		}
		return otpResult{body: map[string]any{"options": ask.Response}}, nil
	})
}

// confirmPasskey checks the answer to that; it counts as both the password and
// the code. Called by stepUp only, which counts the failures.
func (s *Server) confirmPasskey(ctx context.Context, tx pgx.Tx, r *http.Request, uid int64, credential json.RawMessage) error {
	at := s.passkeys(r)
	if at == nil {
		return errNoPasskeys
	}
	answer, err := protocol.ParseCredentialRequestResponseBytes(credential)
	if err != nil {
		return otpFail(400, "通行密鑰的資料不完整，請再試一次")
	}
	data, err := takePasskeyChallenge(ctx, tx, answer.Response.CollectedClientData.Challenge, "confirm", &uid, sessionHash(r))
	if err != nil {
		return err
	}
	member, err := loadPasskeyUser(ctx, tx, uid)
	if err != nil {
		return err
	}
	used, err := at.ValidateLogin(member, data, answer)
	if err != nil {
		passkeyRefused("confirm", err)
		if _, err = tx.Exec(ctx, `INSERT INTO otp_failures(user_id) VALUES($1)`, uid); err != nil {
			return err
		}
		return &otpFailure{status: 400, message: "通行密鑰驗證沒有通過，請再試一次或改用密碼確認", commit: true}
	}
	return usePasskey(ctx, tx, uid, member.row(used.ID), used)
}

// proof is how a member who is signed in shows it is still them.
type proof struct {
	Password string          `json:"password"`
	Code     string          `json:"code"`
	Passkey  json.RawMessage `json:"passkey"`
}

func (p proof) given() bool { return p.Password != "" || p.Code != "" || p.withPasskey() }
func (p proof) withPasskey() bool {
	return len(p.Passkey) > 0 && !bytes.Equal(p.Passkey, []byte("null"))
}

// freshSession tells whether the whole sign-in was just made.
func freshSession(ctx context.Context, tx pgx.Tx, r *http.Request) (bool, error) {
	var fresh bool
	err := tx.QueryRow(ctx, `SELECT COALESCE((SELECT otp_verified_at>now()-$2::interval FROM sessions WHERE token_hash=$1),false)`, sessionHash(r), passkeyFresh).Scan(&fresh)
	return fresh, err
}

func (s *Server) passkeyList(w http.ResponseWriter, r *http.Request) {
	ctx, uid := r.Context(), user(r).ID
	items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('id',p.id,'name',p.name,'synced',p.backup_state,'created_at',p.created_at,'last_used_at',p.last_used_at,
		'current',p.id IS NOT DISTINCT FROM (SELECT passkey_id FROM sessions WHERE token_hash=$2),'credential_id',encode(p.credential_id,'hex'))
		FROM passkeys p WHERE p.user_id=$1 ORDER BY p.id`, uid, sessionHash(r))
	if err != nil {
		s.dbError(w, err)
		return
	}
	// The browser compares ids as it is given them, in base64url.
	accepted := []string{}
	for _, item := range items {
		raw, _ := hex.DecodeString(item["credential_id"].(string))
		accepted = append(accepted, protocol.URLEncodedBase64(raw).String())
		delete(item, "credential_id")
	}
	body := map[string]any{"items": items, "limit": passkeyLimit, "available": false, "elsewhere": s.passkeyElsewhere(r)}
	if at := s.passkeys(r); at != nil {
		var handle []byte
		var off, fresh bool
		if err = s.S.DB.QueryRow(ctx, `SELECT COALESCE(passkey_user,''),passkey_hint_off,COALESCE((SELECT otp_verified_at>now()-$3::interval FROM sessions WHERE token_hash=$2),false) FROM users WHERE id=$1`, uid, sessionHash(r), passkeyFresh).Scan(&handle, &off, &fresh); err != nil {
			s.dbError(w, err)
			return
		}
		body["available"], body["hint_off"], body["fresh"] = true, off, fresh
		if len(handle) > 0 {
			body["accepted"] = map[string]any{"rpId": at.Config.RPID, "userId": protocol.URLEncodedBase64(handle).String(), "allAcceptedCredentialIds": accepted}
		}
	}
	write(w, 200, body)
}

// passkeyAddOptions starts a new one: it takes the password and a code, or a
// passkey there already is, unless the member has just signed in.
func (s *Server) passkeyAddOptions(w http.ResponseWriter, r *http.Request) {
	var b proof
	if !decode(w, r, &b) {
		return
	}
	if s.authIPLimit(r, "passkey-add", 30) {
		fail(w, 429, "操作過於頻繁，請稍後再試")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx, uid := r.Context(), user(r).ID
		at := s.passkeys(r)
		if at == nil {
			return otpResult{}, errNoPasskeys
		}
		if b.given() {
			if _, err := s.stepUp(ctx, tx, r, b); err != nil {
				return otpResult{}, err
			}
		} else {
			if _, _, _, err := currentAccount(ctx, tx, r); err != nil {
				return otpResult{}, err
			}
			fresh, err := freshSession(ctx, tx, r)
			if err != nil {
				return otpResult{}, err
			}
			if !fresh {
				return otpResult{}, &otpFailure{status: 403, message: "請先確認身分，再新增通行密鑰", code: passkeyConfirm}
			}
		}
		member, err := loadPasskeyUser(ctx, tx, uid)
		if err != nil {
			return otpResult{}, err
		}
		if len(member.keys) >= passkeyLimit {
			return otpResult{}, otpFail(409, fmt.Sprintf("最多 %d 把通行密鑰，請先移除不用的", passkeyLimit))
		}
		if len(member.handle) == 0 {
			member.handle = []byte(security.Random(32))
			if _, err = tx.Exec(ctx, `UPDATE users SET passkey_user=$2 WHERE id=$1`, uid, member.handle); err != nil {
				return otpResult{}, err
			}
		}
		have := []protocol.CredentialDescriptor{}
		for _, k := range member.keys {
			have = append(have, k.Descriptor())
		}
		ask, data, err := at.BeginRegistration(member, webauthn.WithExclusions(have))
		if err != nil {
			return otpResult{}, err
		}
		if err = keepPasskeyChallenge(ctx, tx, "add", &uid, sessionHash(r), data); err != nil {
			return otpResult{}, err
		}
		return otpResult{body: map[string]any{"options": ask.Response}}, nil
	})
}

func (s *Server) passkeyAdd(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Credential json.RawMessage `json:"credential"`
	}
	if !decode(w, r, &b) {
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx, uid := r.Context(), user(r).ID
		at := s.passkeys(r)
		if at == nil {
			return otpResult{}, errNoPasskeys
		}
		if _, _, _, err := currentAccount(ctx, tx, r); err != nil {
			return otpResult{}, err
		}
		answer, err := protocol.ParseCredentialCreationResponseBytes(b.Credential)
		if err != nil {
			return otpResult{}, otpFail(400, "通行密鑰的資料不完整，請再試一次")
		}
		data, err := takePasskeyChallenge(ctx, tx, answer.Response.CollectedClientData.Challenge, "add", &uid, sessionHash(r))
		if err != nil {
			return otpResult{}, err
		}
		member, err := loadPasskeyUser(ctx, tx, uid)
		if err != nil {
			return otpResult{}, err
		}
		if len(member.keys) >= passkeyLimit {
			return otpResult{}, otpFail(409, fmt.Sprintf("最多 %d 把通行密鑰，請先移除不用的", passkeyLimit))
		}
		made, err := at.CreateCredential(member, data, answer)
		if err != nil {
			passkeyRefused("add", err)
			return otpResult{}, &otpFailure{status: 400, message: "這把通行密鑰沒有通過驗證，請再試一次", commit: true}
		}
		name, transports := passkeyName(made, len(member.keys)+1), []string{}
		for _, t := range made.Transport {
			transports = append(transports, string(t))
		}
		aaguid := made.Authenticator.AAGUID
		if aaguid == nil {
			aaguid = []byte{}
		}
		var id int64
		err = tx.QueryRow(ctx, `INSERT INTO passkeys(user_id,credential_id,public_key,sign_count,aaguid,transports,backup_eligible,backup_state,name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(credential_id) DO NOTHING RETURNING id`,
			uid, made.ID, made.PublicKey, int64(made.Authenticator.SignCount), aaguid, transports, made.Flags.BackupEligible, made.Flags.BackupState, name).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return otpResult{}, &otpFailure{status: 409, message: "這把通行密鑰已經登記過了", commit: true}
		}
		if err != nil {
			return otpResult{}, err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'passkey_added',$2)`, uid, name); err != nil {
			return otpResult{}, err
		}
		if err = passkeyNotice(ctx, tx, uid, true, []string{name}, ""); err != nil {
			return otpResult{}, err
		}
		return otpResult{status: 201, body: map[string]any{"id": id, "name": name}}, nil
	})
}

func (s *Server) passkeyRename(w http.ResponseWriter, r *http.Request) {
	row, err := id(r)
	if err != nil {
		fail(w, 400, "編號不正確")
		return
	}
	var b struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &b) {
		return
	}
	b.Name = strings.TrimSpace(b.Name)
	if n := utf8.RuneCountInString(b.Name); n < 1 || n > 40 || strings.ContainsAny(b.Name, "\r\n") {
		fail(w, 400, "名稱須為 1～40 字")
		return
	}
	tag, err := s.S.DB.Exec(r.Context(), `UPDATE passkeys SET name=$3 WHERE id=$1 AND user_id=$2`, row, user(r).ID, b.Name)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() != 1 {
		fail(w, 404, "找不到這把通行密鑰")
		return
	}
	write(w, 200, map[string]any{"ok": true})
}

// passkeyRemove takes one away, and with it every sign-in made with it but the
// one in use, which did not get lost.
func (s *Server) passkeyRemove(w http.ResponseWriter, r *http.Request) {
	row, err := id(r)
	if err != nil {
		fail(w, 400, "編號不正確")
		return
	}
	s.otpTransaction(w, r, func(tx pgx.Tx) (otpResult, error) {
		ctx, uid := r.Context(), user(r).ID
		if _, _, _, err := currentAccount(ctx, tx, r); err != nil {
			return otpResult{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE sessions SET passkey_id=NULL WHERE token_hash=$1 AND passkey_id=$2`, sessionHash(r), row); err != nil {
			return otpResult{}, err
		}
		var others int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE passkey_id=$1 AND user_id=$2 AND expires_at>now()`, row, uid).Scan(&others); err != nil {
			return otpResult{}, err
		}
		var name string
		err := tx.QueryRow(ctx, `DELETE FROM passkeys WHERE id=$1 AND user_id=$2 RETURNING name`, row, uid).Scan(&name)
		if errors.Is(err, pgx.ErrNoRows) {
			return otpResult{}, otpFail(404, "找不到這把通行密鑰")
		}
		if err != nil {
			return otpResult{}, err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO member_audit(actor_id,user_id,action,reason) VALUES($1,$1,'passkey_removed',$2)`, uid, name); err != nil {
			return otpResult{}, err
		}
		if err = passkeyNotice(ctx, tx, uid, false, []string{name}, "你在「我的帳號」移除"); err != nil {
			return otpResult{}, err
		}
		return otpResult{body: map[string]any{"ok": true, "signed_out": others}}, nil
	})
}

// passkeyHint is 「不再提醒」.
func (s *Server) passkeyHint(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Off bool `json:"off"`
	}
	if !decode(w, r, &b) {
		return
	}
	if _, err := s.S.DB.Exec(r.Context(), `UPDATE users SET passkey_hint_off=$2 WHERE id=$1`, user(r).ID, b.Off); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}

// dropPasskeys takes all of a member's away: the authenticator is being bound
// anew because it was lost, and the phone it was on had the passkey too.
func dropPasskeys(ctx context.Context, tx pgx.Tx, uid int64, why string) error {
	rows, err := tx.Query(ctx, `DELETE FROM passkeys WHERE user_id=$1 RETURNING name`, uid)
	if err != nil {
		return err
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(names) == 0 {
		return err
	}
	return passkeyNotice(ctx, tx, uid, false, names, why)
}

// passkeyNotice tells the member, as an AI connected or cut off is told of
// (ai_notice.go): it is about who gets into the account.
func passkeyNotice(ctx context.Context, tx pgx.Tx, uid int64, added bool, names []string, why string) error {
	var version int64
	var mail bool
	if err := tx.QueryRow(ctx, `SELECT auth_version,email_verified_at IS NOT NULL AND COALESCE(email,'')<>'' FROM users WHERE id=$1`, uid).Scan(&version, &mail); err != nil {
		return err
	}
	event := aiRemoved
	if added {
		event = aiConnected
	}
	title, body := passkeyNoticeText(added, names, why, store.TaipeiNow())
	return accountTell(ctx, tx, "passkey", uid, version, nil, event, title, body, mail)
}

func passkeyNoticeText(added bool, names []string, why string, now time.Time) (title, body string) {
	lines := []string{"名稱：" + strings.Join(names, "、")}
	if added {
		title = "你的暮盤帳號新增了一把通行密鑰"
		lines = append(lines, "時間："+now.Format(aiStamp), "", "以後可以用它直接登入，不必輸入密碼和驗證碼。", "",
			"如果不是你本人操作，請立刻到網站的「我的帳號 → 通行密鑰」移除它，並更改密碼。")
		return title, strings.Join(lines, "\n")
	}
	title = "你的暮盤帳號移除了一把通行密鑰"
	if len(names) > 1 {
		title = fmt.Sprintf("你的暮盤帳號移除了 %d 把通行密鑰", len(names))
	}
	lines = append(lines, "原因："+why, "時間："+now.Format(aiStamp), "", "用它登入的其他裝置已經登出。密碼和驗證器照舊可以登入。", "",
		"如果不是你本人操作，請更改密碼。")
	return title, strings.Join(lines, "\n")
}

// passkeyMakers names the commonest keepers of passkeys by the number they
// give (github.com/passkeydeveloper/passkey-authenticator-aaguids, 2027-01-02).
// It is what the member sees in the list, and nothing is decided by it.
var passkeyMakers = map[string]string{
	"ea9b8d664d011d213ce4b6b48cb575d4": "Google 密碼管理工具",
	"adce000235bcc60a648b0b25f1f05503": "Mac 上的 Chrome",
	"b53976664885aa6bcebfe52262a439a2": "Chromium 瀏覽器",
	"771b48fdd3d44f749232fc157ab0507a": "Mac 上的 Edge",
	"08987058cadc4b81b6e130de50dcbe96": "Windows Hello",
	"9ddd1817af5a4672a2b93e3dd95000a9": "Windows Hello",
	"6028b017b1d44c02b4b3afcdafc96bb2": "Windows Hello",
	"fbfc3007154e4ecc8c0b6e020557d7bd": "Apple 密碼",
	"dd4ec289e01d41c9bb8970fa845d4bf2": "iCloud 鑰匙圈",
	"53414d53554e47000000000000000000": "Samsung Pass",
	"bada5566a7aa401fbd9645619a55120d": "1Password",
	"d548826e79b4db40a3d811116f7e8349": "Bitwarden",
	"531126d6e717415c93203d9aa6981239": "Dashlane",
	"b84e404815dc4dd08640f4f60813c8af": "NordPass",
	"0ea242b443c44a1b8b17dd6d0b6baec6": "Keeper",
	"f38095407f1449c1a8b38f813b225541": "Enpass",
}

func passkeyName(c *webauthn.Credential, n int) string {
	if name := passkeyMakers[hex.EncodeToString(c.Authenticator.AAGUID)]; name != "" {
		return name
	}
	for _, t := range c.Transport {
		if t == protocol.USB || t == protocol.NFC {
			return "安全金鑰"
		}
	}
	return fmt.Sprintf("通行密鑰 %d", n)
}
