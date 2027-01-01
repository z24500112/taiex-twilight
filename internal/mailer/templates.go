package mailer

import (
	"bytes"
	_ "embed"
	"encoding/base64"
	"fmt"
	"html/template"
	"net/url"
	"strings"
)

const TemplateVersion = "brand-2026-11-v4"
const LogoCID = "after-hours-logo"

//go:embed assets/logo.png
var logoPNG []byte

//go:embed templates/message.html
var layout string

type TemplateData struct {
	Template, To, Name, Code, Title, Body, ActionURL string
	Preview                                          bool
}

// Render is shared by real verification, admin preview and host-operator tools.
func Render(d TemplateData) (Message, error) {
	if d.Template == "" {
		d.Template = "registration"
	}
	if d.Template != "password_reset" {
		d.ActionURL = ""
	}
	title, body, notice := d.Title, d.Body, "若不是你本人提出的操作，請忽略此信；如有疑慮，請聯絡平台管理者。"
	preheader := "你有一則新的暮盤帳號通知，請開啟郵件查看詳細內容。"
	switch d.Template {
	case "registration":
		title = "驗證你的 Email"
		preheader = "請使用信內驗證碼完成 Email 驗證，有效 15 分鐘。若非本人申請，請忽略此信。"
		body = "歡迎加入暮盤。請回到註冊或登入畫面，輸入下方驗證碼，完成信箱驗證。"
		notice += " 信箱驗證完成後，仍須管理者審核，並綁定驗證器才能登入。"
	case "email_change":
		title = "確認你的新信箱"
		preheader = "請使用信內驗證碼確認新信箱，有效 15 分鐘。驗證成功前，原信箱仍可使用。"
		body = "你正在新增、更換或驗證帳號 Email。請回到「我的帳號 → 基本資料」，輸入下方驗證碼。"
		notice += " 驗證成功前，原本的 Email 與登入方式保持有效；成功後，其他裝置的登入將失效。"
	case "password_reset":
		title = "重設你的密碼"
		preheader = "請使用信內的一次性連結重設密碼，有效 30 分鐘。若非本人申請，請忽略此信。"
		body = "我們收到你的密碼重設申請。請點選下方按鈕，設定新的密碼。"
		notice += " 完成後所有裝置將登出，登入時仍須使用原本的驗證器。"
		d.Code = ""
		if d.Preview {
			d.ActionURL = "https://stock.z24500112.tw/#reset-password=preview-only"
		}
		u, err := url.Parse(d.ActionURL)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Path != "/" || !strings.HasPrefix(u.Fragment, "reset-password=") {
			return Message{}, fmt.Errorf("invalid reset URL")
		}
	case "notification":
		if title == "" {
			title = "帳號通知"
		}
	case "ai_connection":
		// An AI was connected to the account, or cut off: what to do when it was
		// somebody else is in the body.
		if title == "" {
			title = "AI 連線有變動"
		}
		preheader, _, _ = strings.Cut(strings.TrimSpace(body), "\n")
		notice = "AI 接上或中斷時，暮盤都會寄信通知你。如有疑慮，請聯絡平台管理者。"
	case "passkey":
		// A passkey was added to the account, or removed.
		if title == "" {
			title = "通行密鑰有變動"
		}
		preheader, _, _ = strings.Cut(strings.TrimSpace(body), "\n")
		notice = "通行密鑰新增或移除時，暮盤都會寄信通知你。如有疑慮，請聯絡平台管理者。"
	case "pine_notify":
		// A Pine script notification the member set up: the inbox shows what
		// was found, and the note says where to stop it.
		if title == "" {
			title = "Pine 腳本通知"
		}
		preheader, _, _ = strings.Cut(strings.TrimSpace(body), "\n")
		notice = "這是你在暮盤設定的 Pine 腳本通知。要停止寄送，請到網站的「Pine 腳本通知」停用這個通知。"
	case "disposition_notify":
		// The evening's 處置股 news about the member's watchlist stocks.
		if title == "" {
			title = "自選股處置提醒"
		}
		preheader, _, _ = strings.Cut(strings.TrimSpace(body), "\n")
		notice = "這是暮盤依交易所公告與規則整理的自選股處置提醒，推論僅供參考。要停止寄送，請到網站的「處置股」頁關閉「自選股有變化時寄信給我」。"
	default:
		return Message{}, fmt.Errorf("unknown mail template")
	}
	name := strings.TrimSpace(d.Name)
	if name == "" {
		name = "會員"
	}
	expiry := "驗證碼有效 15 分鐘，只能使用一次。重新寄送後，請使用最新一封信的驗證碼。"
	if d.Template == "password_reset" {
		expiry = "連結有效 30 分鐘，只能使用一次。重新申請後，請使用最新一封信的連結。"
	}
	if d.Template == "notification" || d.Template == "ai_connection" || d.Template == "passkey" || d.Template == "pine_notify" || d.Template == "disposition_notify" {
		expiry = ""
		d.Code = ""
	}
	if d.Preview {
		preheader = "模板預覽｜" + preheader + " 示範驗證碼不能用於驗證。"
		name = "暮盤會員"
		d.Code = "000123"
		if d.Template == "notification" || d.Template == "ai_connection" || d.Template == "passkey" || d.Template == "pine_notify" || d.Template == "disposition_notify" || d.Template == "password_reset" {
			d.Code = ""
		}
		notice = "這是模板預覽，驗證碼僅供展示，不能用於驗證，也不會變更任何帳號。 " + notice
	}
	if d.Preview && d.Template == "password_reset" {
		preheader = "模板預覽｜一次性密碼重設連結，有效 30 分鐘。示範連結不能用於重設。"
		notice = "這是模板預覽，連結僅供展示，不能用於重設，也不會變更任何帳號。 若非本人申請，請忽略此信。"
	}
	subject := "暮盤｜" + title
	if d.Preview {
		subject = "【模板預覽】" + subject
	}
	// Clients choosing the plain-text part should get the same useful inbox summary.
	text := preheader + "\n\n暮盤 / AFTER HOURS\n\n" + title + "\n\n" + name + "，你好：\n\n" + body + "\n\n"
	if d.Code != "" {
		text += "驗證碼：" + d.Code + "\n" + expiry + "\n\n"
	}
	if d.ActionURL != "" {
		text += "重設密碼：" + d.ActionURL + "\n" + expiry + "\n\n"
	}
	text += notice + "\n\n暮盤｜台股研究平台\n此信由系統自動寄送，請勿直接回覆。"
	values := struct {
		Title, Name, Body, Code, Expiry, Notice, ActionURL string
		Preheader, PreheaderPadding                        string
		Preview                                            bool
	}{
		Title: title, Name: name, Body: body, Code: d.Code, Expiry: expiry, Notice: notice, ActionURL: d.ActionURL,
		Preheader: preheader, PreheaderPadding: strings.Repeat("\u200c\u00a0", 80), Preview: d.Preview,
	}
	var b bytes.Buffer
	if err := template.Must(template.New("mail").Parse(layout)).Execute(&b, values); err != nil {
		return Message{}, err
	}
	return Message{To: d.To, Subject: subject, Text: text, HTML: b.String()}, nil
}

func Preview(kind string) (Message, error) {
	m, err := Render(TemplateData{Template: kind, Preview: true})
	// This replacement is only for the website iframe. Outgoing MIME uses the CID.
	m.HTML = strings.ReplaceAll(m.HTML, "cid:"+LogoCID, "data:image/png;base64,"+base64.StdEncoding.EncodeToString(logoPNG))
	return m, err
}
