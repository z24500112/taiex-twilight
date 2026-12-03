package mailer

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"fmt"
	"math/big"
	"mime"
	"net/mail"
	"net/textproto"
	"strings"
	"testing"
	"time"
)

func TestSMTPTLSSubmission(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost"}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	for _, scenario := range []string{"accepted", "auth_denied", "recipient_denied", "data_denied", "timeout"} {
		t.Run(scenario, func(t *testing.T) {
			listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12})
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			transcript := make(chan string, 1)
			go func() {
				conn, e := listener.Accept()
				if e != nil {
					transcript <- ""
					return
				}
				defer conn.Close()
				conn.SetDeadline(time.Now().Add(3 * time.Second))
				reader := bufio.NewReader(conn)
				reply := func(v string) { fmt.Fprint(conn, v+"\r\n") }
				if scenario == "timeout" {
					reader.ReadString('\n')
					transcript <- ""
					return
				}
				reply("220 fixture ESMTP")
				body := ""
				defer func() { transcript <- body }()
				for {
					line, e := reader.ReadString('\n')
					if e != nil {
						return
					}
					line = strings.TrimSpace(line)
					switch {
					case strings.HasPrefix(line, "EHLO"):
						reply("250-fixture\r\n250 AUTH PLAIN")
					case strings.HasPrefix(line, "AUTH PLAIN "):
						decoded, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(line, "AUTH PLAIN "))
						if string(decoded) != "\x00api_token\x00fixture-token" || scenario == "auth_denied" {
							reply("535 Authentication failed")
						} else {
							reply("235 Accepted")
						}
					case strings.HasPrefix(line, "MAIL FROM:"):
						reply("250 OK")
					case strings.HasPrefix(line, "RCPT TO:"):
						if scenario == "recipient_denied" {
							reply("550 Rejected")
						} else {
							reply("250 OK")
						}
					case line == "DATA":
						reply("354 Send data")
						for {
							v, e := reader.ReadString('\n')
							if e != nil {
								return
							}
							if v == ".\r\n" {
								break
							}
							body += v
						}
						if scenario == "data_denied" {
							reply("451 Temporary failure")
						} else {
							reply("250 Submitted")
						}
					case line == "QUIT":
						reply("221 Bye")
						return
					default:
						reply("500 Unexpected")
					}
				}
			}()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			err = sendSMTP(ctx, listener.Addr().String(), "localhost", &tls.Config{ServerName: "localhost", RootCAs: roots, MinVersion: tls.VersionTLS12}, Config{FromEmail: "sender@example.com", FromName: "暮盤", Token: "fixture-token"}, Message{To: "recipient@example.com", Subject: "信箱驗證", Text: "測試驗證碼：000042"})
			// A sandbox may reject the client before Accept; release that listener too.
			listener.Close()
			data := <-transcript
			if scenario != "accepted" {
				if err == nil {
					t.Fatal("SMTP failure accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			msg, err := mail.ReadMessage(strings.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			subject, err := (&mime.WordDecoder{}).DecodeHeader(msg.Header.Get("Subject"))
			if err != nil || subject != "信箱驗證" {
				t.Fatal("UTF-8 subject")
			}
			parts := decodedParts(t, textproto.MIMEHeader(msg.Header), msg.Body)
			if !strings.Contains(string(parts["text/plain"]), "測試驗證碼：000042") || !strings.Contains(string(parts["text/html"]), "000042") || len(parts["image/png"]) == 0 {
				t.Fatal("branded MIME missing content")
			}

		})
	}
}
