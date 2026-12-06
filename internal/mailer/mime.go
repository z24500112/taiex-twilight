package mailer

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"net/textproto"
	"strings"
	"time"
)

func writeEncoded(w io.Writer, data []byte) error {
	b := base64.StdEncoding.EncodeToString(data)
	for len(b) > 0 {
		n := min(76, len(b))
		if _, err := io.WriteString(w, b[:n]+"\r\n"); err != nil {
			return err
		}
		b = b[n:]
	}
	return nil
}
func messageBytes(config Config, m Message) ([]byte, error) {
	for _, v := range []string{config.FromEmail, config.FromName, m.To, m.Subject} {
		if strings.ContainsAny(v, "\r\n") {
			return nil, fmt.Errorf("invalid message header")
		}
	}
	for _, v := range []string{config.FromEmail, m.To} {
		a, e := mail.ParseAddress(v)
		if e != nil || a.Address != v {
			return nil, fmt.Errorf("invalid address")
		}
	}
	if m.HTML == "" {
		rendered, err := Render(TemplateData{Template: "notification", To: m.To, Title: m.Subject, Body: m.Text})
		if err != nil {
			return nil, err
		}
		m.HTML = rendered.HTML
		m.Text = rendered.Text
	}
	var body bytes.Buffer
	alt := multipart.NewWriter(&body)
	p, err := alt.CreatePart(textproto.MIMEHeader{"Content-Type": {"text/plain; charset=UTF-8"}, "Content-Transfer-Encoding": {"base64"}})
	if err != nil {
		return nil, err
	}
	if err = writeEncoded(p, []byte(m.Text)); err != nil {
		return nil, err
	}
	var related bytes.Buffer
	rel := multipart.NewWriter(&related)
	p, err = rel.CreatePart(textproto.MIMEHeader{"Content-Type": {"text/html; charset=UTF-8"}, "Content-Transfer-Encoding": {"base64"}, "Content-ID": {"<message-body>"}})
	if err != nil {
		return nil, err
	}
	if err = writeEncoded(p, []byte(m.HTML)); err != nil {
		return nil, err
	}
	p, err = rel.CreatePart(textproto.MIMEHeader{"Content-Type": {"image/png"}, "Content-Transfer-Encoding": {"base64"}, "Content-ID": {"<" + LogoCID + ">"}, "Content-Disposition": {"inline; filename=after-hours-logo.png"}})
	if err != nil {
		return nil, err
	}
	if err = writeEncoded(p, logoPNG); err != nil {
		return nil, err
	}
	if err = rel.Close(); err != nil {
		return nil, err
	}
	p, err = alt.CreatePart(textproto.MIMEHeader{"Content-Type": {mime.FormatMediaType("multipart/related", map[string]string{"boundary": rel.Boundary(), "type": "text/html", "start": "<message-body>"})}})
	if err != nil {
		return nil, err
	}
	if _, err = p.Write(related.Bytes()); err != nil {
		return nil, err
	}
	if err = alt.Close(); err != nil {
		return nil, err
	}
	contentType, content := mime.FormatMediaType("multipart/alternative", map[string]string{"boundary": alt.Boundary()}), body.Bytes()
	if len(m.Attachments) > 0 {
		// The branded message stays as it is, as the first part beside the files.
		var mixed bytes.Buffer
		mix := multipart.NewWriter(&mixed)
		if p, err = mix.CreatePart(textproto.MIMEHeader{"Content-Type": {contentType}}); err != nil {
			return nil, err
		}
		if _, err = p.Write(content); err != nil {
			return nil, err
		}
		size := 0
		for _, a := range m.Attachments {
			kind := a.Type
			if kind == "" {
				kind = "application/octet-stream"
			}
			disposition := mime.FormatMediaType("attachment", map[string]string{"filename": a.Name})
			if a.Name == "" || strings.ContainsAny(a.Name, "\r\n/\\") || disposition == "" || strings.ContainsAny(kind, "\r\n") || len(a.Data) == 0 {
				return nil, fmt.Errorf("invalid attachment")
			}
			if size += len(a.Data); size > MaxAttachmentBytes {
				return nil, fmt.Errorf("attachments too large")
			}
			if p, err = mix.CreatePart(textproto.MIMEHeader{"Content-Type": {kind}, "Content-Transfer-Encoding": {"base64"}, "Content-Disposition": {disposition}}); err != nil {
				return nil, err
			}
			if err = writeEncoded(p, a.Data); err != nil {
				return nil, err
			}
		}
		if err = mix.Close(); err != nil {
			return nil, err
		}
		contentType, content = mime.FormatMediaType("multipart/mixed", map[string]string{"boundary": mix.Boundary()}), mixed.Bytes()
	}
	var out bytes.Buffer
	fmt.Fprintf(&out, "From: %s\r\nTo: <%s>\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\nContent-Type: %s\r\n\r\n", (&mail.Address{Name: config.FromName, Address: config.FromEmail}).String(), m.To, mime.QEncoding.Encode("UTF-8", m.Subject), time.Now().Format(time.RFC1123Z), contentType)
	out.Write(content)
	return out.Bytes(), nil
}
