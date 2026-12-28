package httpapi

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"twstock/internal/notify"
)

// Whenever an AI is connected to a member's account or cut off, the member is told by
// mail and wherever 通知設定 reaches them.
func TestAINotices(t *testing.T) {
	f := aiSetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO settings(key,value) VALUES('ai-open','{"open":"all"}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
	c, id := f.member("wang")
	f.sql(t, `INSERT INTO notify_channels(user_id,kind,via,label,target,hint,fingerprint) VALUES($1,'telegram','site','我的手機','1','x','f')`, id)
	// Mails are sent one by one; the last of them.
	mail := func() (string, string) {
		t.Helper()
		before := len(f.messages)
		if worked, err := f.app.ProcessAccountMail(ctx); err != nil || !worked || len(f.messages) != before+1 {
			t.Fatal("no mail", worked, err, len(f.messages)-before)
		}
		m := f.messages[before]
		return m.Subject, m.Text
	}
	quiet := func(why string) {
		t.Helper()
		if worked, err := f.app.ProcessAccountMail(ctx); worked || err != nil {
			t.Fatal(why, worked, err)
		}
	}
	var told []notify.Delivery
	tell := func() notify.Delivery {
		t.Helper()
		told = nil
		if err := notify.AINotices(ctx, f.app.S, func(_ context.Context, d notify.Delivery) (notify.Delivery, error) {
			d.ID = int64(len(told) + 1)
			told = append(told, d)
			return d, nil
		}); err != nil || len(told) != 1 {
			t.Fatal(err, told)
		}
		return told[0]
	}
	has := func(text string, parts ...string) {
		t.Helper()
		for _, p := range parts {
			if !strings.Contains(text, p) {
				t.Fatalf("%q is not in %q", p, text)
			}
		}
	}

	got := f.connect(c, "read", "run")
	subject, text := mail()
	has(subject, "暮盤｜Claude 已接上你的暮盤帳號")
	has(text, "連線方式：登入同意", "權限：查詢、建立、修改與執行\n", "如果不是你本人操作", "wang，你好")
	d := tell()
	if d.UserID != id || d.Title != "Claude 已接上你的暮盤帳號" || !slices.Equal(d.Kinds, []string{"telegram"}) || d.Task == nil || d.Task.Kind != "ai" || d.Task.Stage != "connected" || d.Task.Run == 0 {
		t.Fatalf("%+v %+v", d, d.Task)
	}
	quiet("told twice")
	// The member's software gives its access back.
	if status, _ := f.form("/oauth/revoke", map[string][]string{"token": {got["access_token"].(string)}}); status != 200 {
		t.Fatal(status)
	}
	subject, text = mail()
	has(subject, "Claude 已中斷")
	has(text, "原因：由 AI 軟體中斷")
	if d = tell(); d.Task.Stage != "removed" {
		t.Fatalf("%+v", d)
	}
	// A second time ends nothing.
	f.form("/oauth/revoke", map[string][]string{"token": {got["access_token"].(string)}})
	quiet("ended twice")

	// A key, and its end by the member.
	made := f.call(c, "POST", "/ai/keys", map[string]any{"name": "書房電腦", "software": "local", "scopes": []string{"read"}, "days": 30}, 201)
	subject, text = mail()
	has(subject, "地端 AI 已接上")
	has(text, "連線名稱：書房電腦", "連線方式：連線金鑰，有效到 ", "權限：查詢\n")
	if strings.Contains(text, made["key"].(string)) {
		t.Fatal("the key is in the mail")
	}
	tell()
	f.call(c, "DELETE", fmt.Sprintf("/ai/connections/%v", made["id"]), nil, 200)
	_, text = mail()
	has(text, "原因：你在網站的「AI 連線」中斷")
	tell()

	// By an administrator; the password was changed since, and it is told all the same.
	f.connect(c, "read")
	mail()
	tell()
	var connection int64
	if err := f.app.S.DB.QueryRow(ctx, `SELECT id FROM ai_connections WHERE user_id=$1 AND revoked_at IS NULL`, id).Scan(&connection); err != nil {
		t.Fatal(err)
	}
	f.call(f.client, "DELETE", fmt.Sprintf("/admin/ai/connections/%d", connection), nil, 200)
	f.sql(t, `UPDATE users SET auth_version=auth_version+1 WHERE id=$1`, id)
	_, text = mail()
	has(text, "原因：由管理員中斷")
	tell()

	// Without a mailbox that is confirmed only the other ways are left, and without any
	// of them the site's own list.
	f.sql(t, `UPDATE users SET email_verified_at=NULL WHERE id=$1`, id)
	f.sql(t, `UPDATE notify_channels SET disabled_at=now() WHERE user_id=$1`, id)
	f.sql(t, `INSERT INTO ai_connections(user_id,kind,software,name,scopes,auth_version) VALUES($1,'key','grok','Grok','{read}',1)`, id)
	if err := f.app.S.DB.QueryRow(ctx, `SELECT id FROM ai_connections WHERE user_id=$1 AND revoked_at IS NULL`, id).Scan(&connection); err != nil {
		t.Fatal(err)
	}
	f.call(f.client, "DELETE", fmt.Sprintf("/admin/ai/connections/%d", connection), nil, 200)
	quiet("a mail to nobody")
	if d = tell(); !slices.Equal(d.Kinds, []string{"browser"}) || d.Title != "Grok 已中斷，不能再使用你的暮盤帳號" {
		t.Fatalf("%+v", d)
	}
	// One that waited half a day is left alone.
	f.sql(t, `UPDATE ai_notices SET told_at=NULL,created_at=now()-interval '12 hours'`)
	if err := notify.AINotices(ctx, f.app.S, func(_ context.Context, d notify.Delivery) (notify.Delivery, error) {
		t.Fatal("told of what is long over", d)
		return d, nil
	}); err != nil {
		t.Fatal(err)
	}
	// The administrator's list of what was sent has the mails.
	records := f.call(f.client, "GET", "/admin/notify/records?source=ai&way=mail", nil, 200)
	if records["total"].(float64) != 6 {
		t.Fatal(records["total"])
	}
}
