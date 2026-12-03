package mailer

import (
	"bytes"
	"encoding/base64"
	"image/png"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"net/textproto"
	"strings"
	"testing"
)

func TestPasswordResetBrandMail(t *testing.T) {
	link := "https://stock.z24500112.tw/#reset-password=" + strings.Repeat("a", 43)
	m, err := Render(TemplateData{Template: "password_reset", To: "member@example.com", Name: "中文 <&>", ActionURL: link})
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{link, "30 分鐘", "原本的驗證器"} {
		if !strings.Contains(m.HTML, text) || !strings.Contains(m.Text, text) {
			t.Fatalf("missing %s", text)
		}
	}
	if strings.Contains(m.HTML, "你的驗證碼") || strings.Contains(m.Text, "15 分鐘") || strings.Contains(strings.SplitN(m.Text, "\n", 2)[0], "#reset-password=") {
		t.Fatal("incorrect reset content or leaked inbox token")
	}
	if !strings.Contains(m.HTML, "&lt;&amp;&gt;") || !strings.Contains(m.HTML, "cid:"+LogoCID) {
		t.Fatal("escaping or logo")
	}
	preview, err := Preview("password_reset")
	if err != nil || !strings.Contains(preview.Text, "preview-only") || !strings.Contains(preview.Text, "不能用於重設") || strings.Contains(preview.Text, "000123") {
		t.Fatal("unsafe reset preview")
	}
	for _, bad := range []string{"http://localhost:8080/#reset-password=x", "javascript:alert(1)", "https://user:pass@example.com/#reset-password=x", "https://example.com/?token=x#reset-password=x"} {
		if _, err = Render(TemplateData{Template: "password_reset", ActionURL: bad}); err == nil {
			t.Fatal("unsafe action URL")
		}
	}
	raw, err := messageBytes(Config{FromEmail: "sender@example.com", FromName: "暮盤"}, m)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	parts := decodedParts(t, textproto.MIMEHeader(msg.Header), msg.Body)
	if string(parts["text/plain"]) != m.Text || string(parts["text/html"]) != m.HTML || len(parts["image/png"]) == 0 {
		t.Fatal("reset MIME")
	}
}

func decodedParts(t *testing.T, h textproto.MIMEHeader, r io.Reader) map[string][]byte {
	t.Helper()
	kind, params, e := mime.ParseMediaType(h.Get("Content-Type"))
	if e != nil {
		t.Fatal(e)
	}
	parts := map[string][]byte{}
	if strings.HasPrefix(kind, "multipart/") {
		reader := multipart.NewReader(r, params["boundary"])
		for {
			p, e := reader.NextPart()
			if e == io.EOF {
				break
			}
			if e != nil {
				t.Fatal(e)
			}
			for k, v := range decodedParts(t, p.Header, p) {
				parts[k] = v
			}
		}
	} else {
		if h.Get("Content-Transfer-Encoding") == "base64" {
			r = base64.NewDecoder(base64.StdEncoding, r)
		}
		b, e := io.ReadAll(r)
		if e != nil {
			t.Fatal(e)
		}
		parts[kind] = b
		if kind == "image/png" && h.Get("Content-ID") != "<"+LogoCID+">" {
			t.Fatal("missing logo CID")
		}
	}
	return parts
}
func TestBrandTemplatesAndMIME(t *testing.T) {
	for _, kind := range []string{"registration", "email_change", "notification"} {
		m, e := Render(TemplateData{Template: kind, To: "member@example.com", Name: `中文 <script>alert("x")</script> & ` + strings.Repeat("長", 50), Code: "000042", Title: "通知", Body: "第一行\n第二行"})
		if e != nil {
			t.Fatal(e)
		}
		if strings.Contains(m.HTML, "<script>") || strings.Contains(m.HTML, "#ZgotmplZ") || strings.Contains(m.HTML, "localhost") {
			t.Fatal("unsafe template")
		}
		if !strings.Contains(m.HTML, "&lt;script&gt;") {
			t.Fatal("name not escaped")
		}
		raw, e := messageBytes(Config{FromEmail: "sender@example.com", FromName: "暮盤"}, m)
		if e != nil {
			t.Fatal(e)
		}
		msg, e := mail.ReadMessage(bytes.NewReader(raw))
		if e != nil {
			t.Fatal(e)
		}
		content, p, e := mime.ParseMediaType(msg.Header.Get("Content-Type"))
		if e != nil || content != "multipart/alternative" {
			t.Fatal("alternative required")
		}
		alt := multipart.NewReader(msg.Body, p["boundary"])
		text, _ := alt.NextPart()
		if !strings.HasPrefix(text.Header.Get("Content-Type"), "text/plain") {
			t.Fatal("plain first")
		}
		io.Copy(io.Discard, text)
		related, _ := alt.NextPart()
		rel, params, _ := mime.ParseMediaType(related.Header.Get("Content-Type"))
		if rel != "multipart/related" || params["type"] != "text/html" || params["start"] != "<message-body>" {
			t.Fatal("related structure")
		}
		msg, _ = mail.ReadMessage(bytes.NewReader(raw))
		parts := decodedParts(t, textproto.MIMEHeader(msg.Header), msg.Body)
		if string(parts["text/plain"]) != m.Text || string(parts["text/html"]) != m.HTML {
			t.Fatal("MIME content changed")
		}
		if _, e = png.Decode(bytes.NewReader(parts["image/png"])); e != nil {
			t.Fatal("invalid logo PNG")
		}
		if kind != "notification" && (!strings.Contains(m.Text, "000042") || !strings.Contains(m.HTML, "000042")) {
			t.Fatal("leading zero lost")
		}
	}
	m, e := Preview("registration")
	if e != nil || !strings.Contains(m.Subject, "模板預覽") || !strings.Contains(m.HTML, "data:image/png;base64,") || !strings.Contains(m.Text, "不能用於驗證") {
		t.Fatal("preview mismatch")
	}
	if _, e = Render(TemplateData{Template: "arbitrary"}); e == nil {
		t.Fatal("unknown template")
	}
	if _, e = messageBytes(Config{FromEmail: "sender@example.com"}, Message{To: "a@example.com", Subject: "bad\r\nBcc: bad@example.com"}); e == nil {
		t.Fatal("header injection")
	}
}

func TestInboxSummaryPrecedesDecorativeLogo(t *testing.T) {
	for _, kind := range []string{"registration", "email_change", "notification"} {
		for _, preview := range []bool{false, true} {
			m, err := Render(TemplateData{Template: kind, Name: "會員", Code: "123456", Preview: preview})
			if err != nil {
				t.Fatal(err)
			}
			body := m.HTML[strings.Index(m.HTML, "<body"):]
			body = body[strings.Index(body, ">")+1:]
			first := strings.TrimSpace(body)
			if !strings.HasPrefix(first, `<div class="mail-preheader"`) {
				t.Fatal("inbox summary must be the first body content")
			}
			summary := first[strings.Index(first, ">")+1 : strings.Index(first, "<span>")]
			plainSummary := strings.SplitN(m.Text, "\n", 2)[0]
			if summary != plainSummary || strings.Contains(summary, "123456") || strings.Contains(summary, "000123") {
				t.Fatal("HTML and plain summaries must match without exposing the verification code")
			}
			if strings.HasPrefix(summary, "模板預覽｜") != preview {
				t.Fatal("preview summary must be clearly identified")
			}
			for _, unwanted := range []string{"金色 K 線", "黃金K線"} {
				if strings.Contains(m.HTML, unwanted) || strings.Contains(m.Text, unwanted) {
					t.Fatal("decorative logo description leaked into mail")
				}
			}
			for _, required := range []string{`alt="" role="presentation"`, `cid:after-hours-logo`, `display:none !important`, `mso-hide:all`, `bgcolor="#111e30"`, `color-scheme:only light`, `-webkit-text-fill-color:#dec18c`} {
				if !strings.Contains(m.HTML, required) {
					t.Fatalf("missing inbox or approved brand styling: %s", required)
				}
			}
			if kind == "email_change" && !strings.Contains(summary, "確認新信箱") || kind == "registration" && !strings.Contains(summary, "完成 Email 驗證") {
				t.Fatal("wrong template purpose in inbox summary")
			}
		}
	}
}
