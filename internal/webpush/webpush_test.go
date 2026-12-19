package webpush

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func decode(t *testing.T, s string) []byte {
	t.Helper()
	b, err := b64.DecodeString(s)
	if err != nil {
		t.Fatalf("decode %q: %v", s, err)
	}
	return b
}

// RFC 8291 Appendix A: the same keys and salt give the same message.
func TestEncryptMatchesRFC8291(t *testing.T) {
	server, err := ecdh.P256().NewPrivateKey(decode(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	if got := b64.EncodeToString(server.PublicKey().Bytes()); got != "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8" {
		t.Fatalf("server public = %s", got)
	}
	ua := decode(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
	auth := decode(t, "BTBZMqHH6r4Tts7J_aSIgg")
	salt := decode(t, "DGv6ra1nlYgDCS1FRnbzlw")
	plain := decode(t, "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24")
	if string(plain) != "When I grow up, I want to be a watermelon" {
		t.Fatalf("plaintext = %q", plain)
	}
	got, err := encrypt(server, ua, auth, salt, plain)
	if err != nil {
		t.Fatal(err)
	}
	header := decode(t, "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")
	cipherText := decode(t, "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ")
	want := append(header, cipherText...)
	if !bytes.Equal(got, want) {
		t.Fatalf("message\n got %s\nwant %s", b64.EncodeToString(got), b64.EncodeToString(want))
	}
	// The browser's side decrypts it back.
	uaPrivate, err := ecdh.P256().NewPrivateKey(decode(t, "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"))
	if err != nil {
		t.Fatal(err)
	}
	back, err := Decrypt(uaPrivate, auth, got)
	if err != nil || string(back) != string(plain) {
		t.Fatalf("decrypt = %q, %v", back, err)
	}
}

// testSubscription is a browser subscription whose private key the test keeps.
func testSubscription(t *testing.T, endpoint string) (Subscription, *ecdh.PrivateKey, []byte) {
	t.Helper()
	ua, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	rand.Read(auth)
	return Subscription{Endpoint: endpoint, P256dh: b64.EncodeToString(ua.PublicKey().Bytes()), Auth: b64.EncodeToString(auth)}, ua, auth
}

func TestKeysRoundTripAndVAPID(t *testing.T) {
	keys, err := GenerateKeys()
	if err != nil {
		t.Fatal(err)
	}
	private, err := keys.Private()
	if err != nil {
		t.Fatal(err)
	}
	again, err := ParseKeys(private)
	if err != nil || again.Public() != keys.Public() {
		t.Fatalf("parse: %v %s %s", err, again.Public(), keys.Public())
	}
	if len(decode(t, keys.Public())) != 65 {
		t.Fatal("public key is not an uncompressed P-256 point")
	}
	exp := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	header, err := keys.Authorization("https://fcm.googleapis.com/fcm/send/abc", "https://stock.example.com", exp)
	if err != nil {
		t.Fatal(err)
	}
	rest, ok := strings.CutPrefix(header, "vapid t=")
	if !ok {
		t.Fatalf("header = %s", header)
	}
	jwt, k, ok := strings.Cut(rest, ", k=")
	if !ok || k != keys.Public() {
		t.Fatalf("header = %s", header)
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt = %s", jwt)
	}
	var claims map[string]any
	if err := json.Unmarshal(decode(t, parts[1]), &claims); err != nil {
		t.Fatal(err)
	}
	if claims["aud"] != "https://fcm.googleapis.com" || claims["sub"] != "https://stock.example.com" || claims["exp"] != float64(exp.Unix()) {
		t.Fatalf("claims = %v", claims)
	}
	sig := decode(t, parts[2])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	public, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), decode(t, k))
	if err != nil {
		t.Fatal(err)
	}
	if len(sig) != 64 || !ecdsa.Verify(public, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("ES256 signature does not verify")
	}
	if _, err := ParseKeys("not-a-key"); err == nil {
		t.Fatal("a bad key parsed")
	}
}

func TestSubscriptionValidate(t *testing.T) {
	sub, _, _ := testSubscription(t, "https://fcm.googleapis.com/fcm/send/x")
	if err := sub.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []Subscription{
		{Endpoint: "http://fcm.googleapis.com/x", P256dh: sub.P256dh, Auth: sub.Auth},
		{Endpoint: sub.Endpoint, P256dh: "AAAA", Auth: sub.Auth},
		{Endpoint: sub.Endpoint, P256dh: sub.P256dh, Auth: "AAAA"},
	} {
		if bad.Validate() == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
}

func TestSenderDeliversAndReadsAnswers(t *testing.T) {
	var got struct {
		header http.Header
		body   []byte
	}
	status := http.StatusCreated
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.header = r.Header.Clone()
		got.body, _ = io.ReadAll(r.Body)
		if status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "7")
		}
		w.WriteHeader(status)
	}))
	defer srv.Close()
	keys, _ := GenerateKeys()
	sender := &Sender{Keys: keys, Subject: "https://stock.example.com", Client: srv.Client()}
	sub, ua, auth := testSubscription(t, srv.URL+"/push/1")
	payload := []byte(`{"title":"布林上軌突破","body":"2330 台積電"}`)
	r := sender.Send(context.Background(), sub, Message{Payload: payload, TTL: 600, Urgency: "high", Topic: "rule-7"})
	if !r.OK() {
		t.Fatalf("send: %+v", r)
	}
	if got.header.Get("Content-Encoding") != "aes128gcm" || got.header.Get("TTL") != "600" || got.header.Get("Urgency") != "high" || got.header.Get("Topic") != "rule-7" || !strings.HasPrefix(got.header.Get("Authorization"), "vapid t=") {
		t.Fatalf("headers = %v", got.header)
	}
	back, err := Decrypt(ua, auth, got.body)
	if err != nil || string(back) != string(payload) {
		t.Fatalf("decrypt = %q, %v", back, err)
	}
	first := got.header.Get("Authorization")
	sender.Send(context.Background(), sub, Message{Payload: payload})
	if got.header.Get("Authorization") != first {
		t.Fatal("the VAPID token was not reused")
	}
	status = http.StatusGone
	if r := sender.Send(context.Background(), sub, Message{Payload: payload}); !r.Gone || r.OK() {
		t.Fatalf("410: %+v", r)
	}
	status = http.StatusTooManyRequests
	if r := sender.Send(context.Background(), sub, Message{Payload: payload}); r.RetryAfter != 7*time.Second || r.OK() {
		t.Fatalf("429: %+v", r)
	}
	status = http.StatusBadRequest
	if r := sender.Send(context.Background(), sub, Message{Payload: payload}); r.Err == nil || r.Gone {
		t.Fatalf("400: %+v", r)
	}
	if _, err := Encrypt(sub, bytes.Repeat([]byte("x"), MaxPayload+1)); err == nil {
		t.Fatal("an oversized payload was encrypted")
	}
}
