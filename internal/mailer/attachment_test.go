package mailer

import (
	"bytes"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"net/textproto"
	"strings"
	"testing"
)

const workbookType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

// A message with a file keeps its branded body as the first part and carries
// the file beside it.
func TestAttachmentsTravelBesideTheBrandedMessage(t *testing.T) {
	workbook := bytes.Repeat([]byte{'P', 'K', 3, 4, 0, 255}, 700)
	m := Message{To: "member@example.com", Subject: "Pine 腳本通知", Text: "今日 3 檔符合", Attachments: []Attachment{
		{Name: "pine-notify-20261204.xlsx", Type: workbookType, Data: workbook},
		{Name: "通知 清單.csv", Data: []byte("代號,名稱\n2330,台積電\n")}}}
	raw, err := messageBytes(Config{FromEmail: "sender@example.com", FromName: "暮盤"}, m)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	kind, params, err := mime.ParseMediaType(msg.Header.Get("Content-Type"))
	if err != nil || kind != "multipart/mixed" {
		t.Fatal(kind, err)
	}
	mixed := multipart.NewReader(msg.Body, params["boundary"])
	first, err := mixed.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	if body, _, _ := mime.ParseMediaType(first.Header.Get("Content-Type")); body != "multipart/alternative" {
		t.Fatalf("the message is not the first part: %s", body)
	}
	branded := decodedParts(t, first.Header, first)
	if !strings.Contains(string(branded["text/plain"]), "今日 3 檔符合") || !strings.Contains(string(branded["text/html"]), "今日 3 檔符合") || len(branded["image/png"]) == 0 {
		t.Fatal("branded body changed")
	}
	names := []string{}
	for {
		part, err := mixed.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		disposition, values, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil || disposition != "attachment" {
			t.Fatal(disposition, err)
		}
		names = append(names, values["filename"])
		file := decodedParts(t, part.Header, part)
		switch values["filename"] {
		case "pine-notify-20261204.xlsx":
			if !bytes.Equal(file[workbookType], workbook) {
				t.Fatal("workbook bytes changed")
			}
		case "通知 清單.csv":
			// No type given: an opaque file.
			if string(file["application/octet-stream"]) != "代號,名稱\n2330,台積電\n" {
				t.Fatalf("%q", file)
			}
		}
	}
	if len(names) != 2 || names[0] != "pine-notify-20261204.xlsx" || names[1] != "通知 清單.csv" {
		t.Fatalf("attachments %q", names)
	}
	// Every line of the encoded file fits a mail line.
	for _, line := range strings.Split(string(raw), "\r\n") {
		if len(line) > 998 {
			t.Fatal("line too long")
		}
	}
}

func TestAMessageWithoutFilesIsNotWrapped(t *testing.T) {
	raw, err := messageBytes(Config{FromEmail: "sender@example.com", FromName: "暮盤"}, Message{To: "member@example.com", Subject: "通知", Text: "內容"})
	if err != nil {
		t.Fatal(err)
	}
	msg, _ := mail.ReadMessage(bytes.NewReader(raw))
	if kind, _, _ := mime.ParseMediaType(msg.Header.Get("Content-Type")); kind != "multipart/alternative" {
		t.Fatal(kind)
	}
	if parts := decodedParts(t, textproto.MIMEHeader(msg.Header), msg.Body); len(parts) != 3 {
		t.Fatalf("parts %d", len(parts))
	}
}

func TestAttachmentsAreChecked(t *testing.T) {
	send := func(a ...Attachment) error {
		_, err := messageBytes(Config{FromEmail: "sender@example.com"}, Message{To: "member@example.com", Subject: "通知", Text: "內容", Attachments: a})
		return err
	}
	data := []byte("x")
	for name, files := range map[string][]Attachment{
		"no name":           {{Data: data}},
		"header injection":  {{Name: "a.xlsx\r\nBcc: other@example.com", Data: data}},
		"a path":            {{Name: "../a.xlsx", Data: data}},
		"a windows path":    {{Name: `c:\a.xlsx`, Data: data}},
		"type injection":    {{Name: "a.xlsx", Type: "text/plain\r\nX: y", Data: data}},
		"empty":             {{Name: "a.xlsx"}},
		"too large":         {{Name: "a.bin", Data: make([]byte, MaxAttachmentBytes+1)}},
		"too large in all":  {{Name: "a.bin", Data: make([]byte, MaxAttachmentBytes/2+1)}, {Name: "b.bin", Data: make([]byte, MaxAttachmentBytes/2+1)}},
		"one bad among two": {{Name: "a.xlsx", Data: data}, {Name: "", Data: data}},
	} {
		if send(files...) == nil {
			t.Fatalf("accepted: %s", name)
		}
	}
	if err := send(Attachment{Name: "a.xlsx", Type: workbookType, Data: data}); err != nil {
		t.Fatal(err)
	}
}

// A Pine script notification is the member's own: the inbox line is what was
// found, and the note says where to stop it, not how to verify an account.
func TestPineNotificationMessage(t *testing.T) {
	m, err := Render(TemplateData{Template: "pine_notify", To: "member@example.com", Name: "阿明", Code: "000042",
		Title: "Pine 腳本通知｜墓盤｜2026-12-04：2 檔符合", Body: "「墓盤」在 2026-12-04 的日 K 計算完成：範圍 5 檔，2 檔符合。\n\n2330 台積電：帶量主攻 <b>"})
	if err != nil {
		t.Fatal(err)
	}
	if m.Subject != "暮盤｜Pine 腳本通知｜墓盤｜2026-12-04：2 檔符合" || m.To != "member@example.com" {
		t.Fatal(m.Subject, m.To)
	}
	for _, want := range []string{"「墓盤」在 2026-12-04 的日 K 計算完成", "阿明，你好", "2330 台積電：帶量主攻 <b>", "停用這個通知"} {
		if !strings.Contains(m.Text, want) {
			t.Fatalf("text lacks %q", want)
		}
	}
	// The first line of the result leads the plain text, as the inbox summary.
	if !strings.HasPrefix(m.Text, "「墓盤」在 2026-12-04 的日 K 計算完成：範圍 5 檔，2 檔符合。\n") {
		t.Fatal(m.Text[:80])
	}
	if strings.Contains(m.Text, "000042") || strings.Contains(m.Text, "驗證碼") || strings.Contains(m.HTML, "000042") || strings.Contains(m.HTML, "帶量主攻 <b>") ||
		!strings.Contains(m.HTML, "帶量主攻 &lt;b&gt;") {
		t.Fatal("a notification carries no code, and its text is escaped")
	}
	if untitled, _ := Render(TemplateData{Template: "pine_notify", Body: "內容"}); untitled.Subject != "暮盤｜Pine 腳本通知" {
		t.Fatal(untitled.Subject)
	}
}
