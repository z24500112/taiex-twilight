package mailer

import (
	"context"
	"crypto/tls"
	"net"
	"net/smtp"
	"time"
)

const Host = "smtp.mx.cloudflare.net"
const Port = 465

type Config struct{ FromEmail, FromName, Token string }
type Message struct{ To, Subject, Text, HTML string }

func Send(ctx context.Context, config Config, message Message) error {
	return sendSMTP(ctx, net.JoinHostPort(Host, "465"), Host, &tls.Config{ServerName: Host, MinVersion: tls.VersionTLS12}, config, message)
}

func sendSMTP(ctx context.Context, address, host string, tlsConfig *tls.Config, config Config, message Message) error {
	data, err := messageBytes(config, message)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 10 * time.Second}, Config: tlsConfig}
	conn, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	conn.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return err
	}
	defer client.Close()
	if err = client.Auth(smtp.PlainAuth("", "api_token", config.Token, host)); err != nil {
		return err
	}
	if err = client.Mail(config.FromEmail); err != nil {
		return err
	}
	if err = client.Rcpt(message.To); err != nil {
		return err
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	_, err = writer.Write(data)
	if err != nil {
		writer.Close()
		return err
	}
	// DATA acceptance is the submission result; a failed QUIT must not trigger duplicate sending.
	if err = writer.Close(); err != nil {
		return err
	}
	_ = client.Quit()
	return nil
}
