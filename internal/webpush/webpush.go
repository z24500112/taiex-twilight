// Package webpush sends Web Push messages: the payload encrypted for a
// browser's push subscription (RFC 8291, aes128gcm) and the request signed
// with the site's VAPID key (RFC 8292). The browser's push service (Chrome's,
// Edge's, Firefox's) delivers it to the service worker, which shows it as a
// system notification, a Windows toast on Windows.
package webpush

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"crypto/hkdf"
)

// recordSize is the aes128gcm record size: one record holds any payload a
// push service accepts (4 KiB at most).
const recordSize = 4096

// MaxPayload is the largest plaintext one record carries: the record less the
// padding delimiter and the AEAD tag.
const MaxPayload = recordSize - 1 - 16 - 86

var b64 = base64.RawURLEncoding

// Keys is the site's VAPID key pair (ECDSA P-256).
type Keys struct{ private *ecdsa.PrivateKey }

// GenerateKeys makes a new VAPID key pair.
func GenerateKeys() (Keys, error) {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	return Keys{k}, err
}

// ParseKeys reads a private key as Private gives it.
func ParseKeys(private string) (Keys, error) {
	raw, err := b64.DecodeString(private)
	if err != nil {
		return Keys{}, fmt.Errorf("推播私鑰格式不正確")
	}
	k, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), raw)
	if err != nil {
		return Keys{}, fmt.Errorf("推播私鑰格式不正確")
	}
	return Keys{k}, nil
}

// Private is the private scalar, base64url: keep it encrypted.
func (k Keys) Private() (string, error) {
	raw, err := k.private.Bytes()
	return b64.EncodeToString(raw), err
}

// Public is the uncompressed public point, base64url: the browser's
// applicationServerKey and the "k" of the Authorization header.
func (k Keys) Public() string {
	raw, _ := k.private.PublicKey.Bytes()
	return b64.EncodeToString(raw)
}

// Subscription is a browser's PushSubscription: its endpoint and keys, base64url.
type Subscription struct {
	Endpoint string `json:"endpoint"`
	P256dh   string `json:"p256dh"`
	Auth     string `json:"auth"`
}

// Validate checks a subscription before it is stored: an https endpoint, a
// P-256 public key and a 16-byte authentication secret.
func (s Subscription) Validate() error {
	u, err := url.Parse(s.Endpoint)
	if err != nil || u.Scheme != "https" || u.Host == "" || len(s.Endpoint) > 2048 {
		return fmt.Errorf("推播端點不正確")
	}
	public, err := b64.DecodeString(strings.TrimRight(s.P256dh, "="))
	if err != nil {
		return fmt.Errorf("推播金鑰不正確")
	}
	if _, err = ecdh.P256().NewPublicKey(public); err != nil {
		return fmt.Errorf("推播金鑰不正確")
	}
	auth, err := b64.DecodeString(strings.TrimRight(s.Auth, "="))
	if err != nil || len(auth) != 16 {
		return fmt.Errorf("推播驗證碼不正確")
	}
	return nil
}

// Encrypt encrypts payload for sub as one aes128gcm record (RFC 8291).
func Encrypt(sub Subscription, payload []byte) ([]byte, error) {
	server, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err = rand.Read(salt); err != nil {
		return nil, err
	}
	public, err := b64.DecodeString(strings.TrimRight(sub.P256dh, "="))
	if err != nil {
		return nil, fmt.Errorf("推播金鑰不正確")
	}
	auth, err := b64.DecodeString(strings.TrimRight(sub.Auth, "="))
	if err != nil || len(auth) != 16 {
		return nil, fmt.Errorf("推播驗證碼不正確")
	}
	return encrypt(server, public, auth, salt, payload)
}

// encrypt is Encrypt with the server's ephemeral key and the salt given.
func encrypt(server *ecdh.PrivateKey, uaPublic, auth, salt, payload []byte) ([]byte, error) {
	if len(payload) > MaxPayload {
		return nil, fmt.Errorf("推播內容過長")
	}
	ua, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, fmt.Errorf("推播金鑰不正確")
	}
	secret, err := server.ECDH(ua)
	if err != nil {
		return nil, err
	}
	asPublic := server.PublicKey().Bytes()
	prkKey, err := hkdf.Extract(sha256.New, secret, auth)
	if err != nil {
		return nil, err
	}
	keyInfo := append(append([]byte("WebPush: info\x00"), uaPublic...), asPublic...)
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	header := make([]byte, 0, 86)
	header = append(header, salt...)
	header = binary.BigEndian.AppendUint32(header, recordSize)
	header = append(header, byte(len(asPublic)))
	header = append(header, asPublic...)
	// The last (only) record ends with the 0x02 padding delimiter.
	plain := append(bytes.Clone(payload), 0x02)
	return gcm.Seal(header, nonce, plain, nil), nil
}

// Decrypt is the browser's half of RFC 8291: it opens a message with the
// subscription's private key and authentication secret. The site never
// does this; tests and checks do.
func Decrypt(ua *ecdh.PrivateKey, auth, message []byte) ([]byte, error) {
	if len(message) < 21 {
		return nil, fmt.Errorf("推播內容過短")
	}
	salt, rs, idlen := message[:16], binary.BigEndian.Uint32(message[16:20]), int(message[20])
	if rs != recordSize || len(message) < 21+idlen {
		return nil, fmt.Errorf("推播內容格式不正確")
	}
	asPublic, body := message[21:21+idlen], message[21+idlen:]
	as, err := ecdh.P256().NewPublicKey(asPublic)
	if err != nil {
		return nil, err
	}
	secret, err := ua.ECDH(as)
	if err != nil {
		return nil, err
	}
	prkKey, err := hkdf.Extract(sha256.New, secret, auth)
	if err != nil {
		return nil, err
	}
	info := append(append([]byte("WebPush: info\x00"), ua.PublicKey().Bytes()...), asPublic...)
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(info), 32)
	if err != nil {
		return nil, err
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plain, err := gcm.Open(nil, nonce, body, nil)
	if err != nil {
		return nil, err
	}
	if len(plain) == 0 || plain[len(plain)-1] != 0x02 {
		return nil, fmt.Errorf("推播內容格式不正確")
	}
	return plain[:len(plain)-1], nil
}

// Authorization is the VAPID header value for a push to endpoint: a JWT for
// the endpoint's origin, valid until exp, signed with k (RFC 8292).
func (k Keys) Authorization(endpoint, subject string, exp time.Time) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("推播端點不正確")
	}
	claims := map[string]any{"aud": u.Scheme + "://" + u.Host, "exp": exp.Unix()}
	if subject != "" {
		claims["sub"] = subject
	}
	head := b64.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`))
	body, _ := json.Marshal(claims)
	signing := head + "." + b64.EncodeToString(body)
	digest := sha256.Sum256([]byte(signing))
	r, s, err := ecdsa.Sign(rand.Reader, k.private, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return "vapid t=" + signing + "." + b64.EncodeToString(sig) + ", k=" + k.Public(), nil
}

// Message is one push: the encrypted payload's plaintext and the delivery
// headers. TTL is how many seconds the push service keeps it for an offline
// browser; a newer message with the same Topic replaces one not yet delivered.
type Message struct {
	Payload []byte
	TTL     int
	Urgency string
	Topic   string
}

// Result is what the push service answered.
type Result struct {
	Status int
	// Gone: the subscription no longer exists (404, 410); drop it.
	Gone bool
	// RetryAfter is the wait a 429 asked for.
	RetryAfter time.Duration
	Err        error
}

// OK reports a push the service accepted.
func (r Result) OK() bool { return r.Err == nil && r.Status >= 200 && r.Status < 300 }

// Sender sends pushes signed with Keys. Subject is the VAPID contact, the
// site's https origin. Tokens are reused per push service for their hour.
type Sender struct {
	Keys    Keys
	Subject string
	Client  *http.Client
	Now     func() time.Time

	mu     sync.Mutex
	tokens map[string]token
}

type token struct {
	value string
	until time.Time
}

func (s *Sender) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Sender) authorization(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", fmt.Errorf("推播端點不正確")
	}
	origin := u.Scheme + "://" + u.Host
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if t, ok := s.tokens[origin]; ok && now.Before(t.until) {
		return t.value, nil
	}
	// Valid for 12 hours, reused for one: RFC 8292 allows at most 24.
	value, err := s.Keys.Authorization(endpoint, s.Subject, now.Add(12*time.Hour))
	if err != nil {
		return "", err
	}
	if s.tokens == nil {
		s.tokens = map[string]token{}
	}
	s.tokens[origin] = token{value, now.Add(time.Hour)}
	return value, nil
}

// Send delivers m to sub once; a 429 is returned with its wait, not retried.
func (s *Sender) Send(ctx context.Context, sub Subscription, m Message) Result {
	body, err := Encrypt(sub, m.Payload)
	if err != nil {
		return Result{Err: err}
	}
	auth, err := s.authorization(sub.Endpoint)
	if err != nil {
		return Result{Err: err}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
	if err != nil {
		return Result{Err: err}
	}
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", strconv.Itoa(max(m.TTL, 0)))
	if m.Urgency != "" {
		req.Header.Set("Urgency", m.Urgency)
	}
	if m.Topic != "" {
		req.Header.Set("Topic", m.Topic)
	}
	client := s.Client
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return Result{Err: err}
	}
	defer resp.Body.Close()
	detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	r := Result{Status: resp.StatusCode}
	switch {
	case r.OK():
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		r.Gone = true
		r.Err = errors.New("推播服務回應訂閱已失效")
	case resp.StatusCode == http.StatusTooManyRequests:
		r.RetryAfter = retryAfter(resp.Header.Get("Retry-After"), s.now())
		r.Err = errors.New("推播服務要求稍後再送")
	default:
		r.Err = fmt.Errorf("推播服務回應 %d：%s", resp.StatusCode, strings.TrimSpace(string(detail)))
	}
	return r
}

// retryAfter reads a Retry-After header: seconds or an HTTP date; 30 s by default.
func retryAfter(v string, now time.Time) time.Duration {
	if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 0 {
		return time.Duration(n) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil && t.After(now) {
		return t.Sub(now)
	}
	return 30 * time.Second
}
