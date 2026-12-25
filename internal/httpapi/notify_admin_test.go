package httpapi

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/notify"
)

// 通知管理: every member's bindings and records for an administrator, one
// stopped and taken back, one tested; nothing of it for anybody else.
func TestNotifyAdmin(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	siteToken := "1111111:" + strings.Repeat("S", 35)
	stand := &chatStandIn{tokens: map[string]bool{siteToken: true}, updates: map[string][]map[string]any{},
		sent: map[string][]map[string]any{}, hooks: map[string][]map[string]any{}, blocked: map[string]bool{}, deadHook: "/404000000/"}
	chats := httptest.NewServer(stand)
	defer chats.Close()
	f.app.NotifyMessenger = &notify.Messenger{TelegramAPI: chats.URL, DiscordAPI: chats.URL, Vault: f.app.Vault, Origin: "https://stock.example", Client: chats.Client()}
	inbox := &pushInbox{got: map[string][][]byte{}}
	pushes := httptest.NewTLSServer(inbox)
	defer pushes.Close()
	sender, err := notify.NewSender(ctx, f.app.S, f.app.Vault, f.app.PublicOrigin)
	if err != nil {
		t.Fatal(err)
	}
	sender.Client = pushes.Client()
	f.app.notifySender = sender

	// Two browsers and a webhook of this member; another member with a chat
	// the bot was blocked in, and one with nothing.
	first, second := newTestBrowser(t, pushes.URL+"/push/first", "Chrome（Windows）"), newTestBrowser(t, pushes.URL+"/push/second", "Edge（Windows）")
	firstID := jsonNumber(call("POST", "/notify/subscriptions", first.body, 201)["id"].(float64))
	call("POST", "/notify/subscriptions", second.body, 201)
	hookPath := "/api/webhooks/123456789012345678/" + strings.Repeat("H", 68)
	hookID := jsonNumber(call("POST", "/notify/channels/discord", map[string]any{"url": chats.URL + hookPath}, 201)["id"].(float64))
	call("PUT", "/notify/telegram-bot", map[string]any{"token": siteToken}, 200)
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,email,status,role) VALUES('another','unused','另一位','another@example.test','active','member'),('nothing','unused','沒有綁定','nothing@example.test','active','member')`)
	var another int64
	f.app.S.DB.QueryRow(ctx, `SELECT id FROM users WHERE username='another'`).Scan(&another)
	f.sql(t, `INSERT INTO notify_channels(user_id,kind,via,label,target,hint,fingerprint,disabled_at,failures,last_error) VALUES($1,'telegram','site','Telegram・小美','987654321','網站機器人','fp',now(),1,'這個聊天室封鎖了機器人')`, another)

	member := func(name string, out map[string]any) map[string]any {
		t.Helper()
		for _, v := range out["items"].([]any) {
			if row := v.(map[string]any); row["display_name"] == name {
				return row
			}
		}
		t.Fatalf("%s is not listed: %v", name, out)
		return nil
	}
	binding := func(row map[string]any, id, kind string) map[string]any {
		t.Helper()
		for _, v := range row["bindings"].([]any) {
			if b := v.(map[string]any); jsonNumber(b["id"].(float64)) == id && b["kind"] == kind {
				return b
			}
		}
		t.Fatalf("%s %s: %v", kind, id, row)
		return nil
	}
	list := call("GET", "/admin/notify/bindings", nil, 200)
	methods, _ := json.Marshal(list["methods"])
	if string(methods) != `[{"failing":0,"kind":"browser","members":1,"off":0,"ok":2,"stopped":0,"total":2},{"failing":0,"kind":"telegram","members":1,"off":1,"ok":0,"stopped":0,"total":1},{"failing":0,"kind":"discord","members":1,"off":0,"ok":1,"stopped":0,"total":1}]` {
		t.Fatal(string(methods))
	}
	if site := list["site_bot"].(map[string]any); site["username"] != "twstock_test_bot" || site["members"] != 1.0 || list["total"] != 3.0 {
		t.Fatal(list)
	}
	if row := member("沒有綁定", list); len(row["bindings"].([]any)) != 0 {
		t.Fatal(row)
	}
	if b := member("另一位", list)["bindings"].([]any)[0].(map[string]any); b["state"] != "off" || b["last_error"] != "這個聊天室封鎖了機器人" || b["via"] != "site" {
		t.Fatal(b)
	}
	for query, want := range map[string]float64{"?kind=telegram": 1, "?show=problem": 1, "?show=none": 1, "?q=ANOTHER": 1, "?kind=browser&show=problem": 0, "?q=100%25": 0} {
		if got := call("GET", "/admin/notify/bindings"+query, nil, 200)["total"]; got != want {
			t.Fatalf("%s: %v", query, got)
		}
	}

	// Stopping one browser: no push of any kind goes there, and neither the
	// member's own registration nor test takes it back.
	stop := func(kind, id, action string, want int) map[string]any {
		t.Helper()
		return call("POST", "/admin/notify/bindings/"+kind+"/"+id+"/"+action, nil, want)
	}
	stop("browser", firstID, "stop", 200)
	stop("discord", hookID, "stop", 200)
	stop("telegram", hookID, "stop", 404)
	stop("browser", "999999", "stop", 404)
	stop("browser", firstID, "remove", 404)
	stop("line", firstID, "stop", 404)
	stop("browser", firstID, "test", 409)
	if out := call("POST", "/notify/subscriptions", first.body, 201); out["stopped"] != true {
		t.Fatal(out)
	}
	call("POST", "/notify/channels/"+hookID+"/test", nil, 409)
	if d := call("POST", "/notify/test", nil, 200); d["sent"] != 1.0 {
		t.Fatal(d)
	}
	if kinds, err := notify.ReachableKinds(ctx, f.app.S, f.uid); err != nil || strings.Join(kinds, " ") != "browser" {
		t.Fatal(kinds, err)
	}
	d, err := notify.Deliver(ctx, f.app.S, sender, f.app.NotifyMessenger, notify.Delivery{UserID: f.uid, RuleName: "急漲", Date: time.Now().Format(time.DateOnly), Title: "規則", Body: "2330", Kinds: []string{"browser", "discord"}})
	if err != nil || d.Sent != 1 || d.Failed != 0 {
		t.Fatalf("%+v %v", d, err)
	}
	if len(inbox.messages("/push/first")) != 0 || len(inbox.messages("/push/second")) != 2 || len(stand.posts(hookPath)) != 0 {
		t.Fatal("a stopped binding was sent to")
	}
	for _, v := range call("GET", "/notify/subscriptions", nil, 200)["items"].([]any) {
		if row := v.(map[string]any); (row["stopped"] == true) != (row["label"] == "Chrome（Windows）") || (row["disabled_at"] != nil) != (row["stopped"] == true) {
			t.Fatal(row)
		}
	}
	if row := call("GET", "/notify/channels", nil, 200)["items"].([]any)[0].(map[string]any); row["stopped"] != true || row["disabled_at"] == nil {
		t.Fatal(row)
	}
	var admin string
	f.app.S.DB.QueryRow(ctx, `SELECT display_name FROM users WHERE id=$1`, f.uid).Scan(&admin)
	if b := binding(member(admin, call("GET", "/admin/notify/bindings", nil, 200)), firstID, "browser"); b["state"] != "stopped" || b["stopped_by"] != admin {
		t.Fatal(b)
	}
	// Signed in on by another member, the browser is a new binding.
	f.sql(t, `UPDATE notify_subscriptions SET user_id=$1 WHERE id=$2::bigint`, another, firstID)
	if out := call("POST", "/notify/subscriptions", first.body, 201); out["stopped"] != false {
		t.Fatal(out)
	}

	// Taken back, it is sent to again; a test goes to that one alone.
	stop("discord", hookID, "restore", 200)
	if out := stop("discord", hookID, "test", 200); out["sent"] != 1.0 || out["rule_name"] != "管理員測試通知" || len(stand.posts(hookPath)) != 1 {
		t.Fatal(out)
	}
	if out := stop("browser", firstID, "test", 200); out["sent"] != 1.0 || len(inbox.messages("/push/first")) != 1 || len(inbox.messages("/push/second")) != 2 {
		t.Fatal(out)
	}
	var audit string
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg(action||' '||reason,'、' ORDER BY id) FROM member_audit WHERE action LIKE 'notify_%' AND actor_id=$1`, f.uid).Scan(&audit)
	if audit != "notify_stop 瀏覽器推播「Chrome（Windows）」、notify_stop Discord「Discord・股票頻道」、notify_restore Discord「Discord・股票頻道」、notify_test Discord「Discord・股票頻道」、notify_test 瀏覽器推播「Chrome（Windows）」" {
		t.Fatal(audit)
	}

	// The records of everybody, the mails among them.
	f.sql(t, `INSERT INTO notify_deliveries(user_id,date,title,body,task,results,sent,failed,created_at) VALUES
		($1,(now() AT TIME ZONE 'Asia/Taipei')::date,'處置股推論','2 檔','{"kind":"disposition"}','[{"channel":1,"kind":"telegram","label":"Telegram・小美","ok":false,"error":"封鎖"}]',0,1,now()+interval '1 minute'),
		($1,(now() AT TIME ZONE 'Asia/Taipei')::date,'回測完成','一批','{"kind":"backtest_batch","run":1}','[]',0,0,now()+interval '2 minutes'),
		($1,(now() AT TIME ZONE 'Asia/Taipei')::date-60,'太久以前','','{"kind":"screening"}','[]',0,0,now()-interval '60 days')`, another)
	f.sql(t, `INSERT INTO disposition_mail_log(user_id,date,symbols,recipient,sent_at,error,dry_run) VALUES
		($1,'2026-12-24','{2330,2317}','another@example.test',now()+interval '3 minutes',NULL,false),
		($1,'2026-12-23','{2330}','another@example.test',NULL,'550 <another@example.test> rejected',false),
		($1,'2026-12-22','{2330}','another@example.test',NULL,NULL,true)`, another)
	f.sql(t, `WITH r AS (INSERT INTO pine_notify_rules(user_id,name,source,universe) VALUES($1,'墓盤','x','{}') RETURNING id)
		INSERT INTO pine_notify_runs(rule_id,user_id,trading_date,origin,state,name,source,bars,universe,markers,notify_all,send_mail,send_empty,total,hits,mail_state,mailed_to,mailed_at,completed_at)
		SELECT id,$1,v.day,'schedule','completed','墓盤','x',500,'{}','[]',false,true,true,1994,7,v.state,'another@example.test',v.at,now() FROM r,(VALUES('sent',now()+interval '4 minutes',date '2026-12-24'),('skipped',NULL::timestamptz,date '2026-12-23')) v(state,at,day)`, another)
	records := call("GET", "/admin/notify/records", nil, 200)
	raw, _ := json.Marshal(records)
	if records["total"] != 9.0 || len(records["members"].([]any)) != 3 {
		t.Fatal(string(raw))
	}
	if top := records["items"].([]any)[0].(map[string]any); top["title"] != "墓盤" || top["body"] != "計算 1994 檔，符合 7 檔" || top["outcome"] != "ok" || top["member"] != "另一位" || top["ways"].([]any)[0] != "mail" {
		t.Fatal(top)
	}
	today := time.Now().In(taipeiZone()).Format(time.DateOnly)
	for query, want := range map[string]float64{"?user=" + jsonNumber(float64(another)): 5, "?source=test": 3, "?source=rule": 1, "?source=backtest": 1, "?source=disposition": 3, "?source=pine_notify": 1,
		"?way=mail": 3, "?way=discord": 1, "?way=telegram": 1, "?way=browser": 3, "?outcome=failed": 2, "?outcome=none": 1, "?outcome=ok": 6,
		"?q=2330": 1, "?q=急漲": 1, "?from=" + today: 9, "?to=2026-01-01": 0, "?way=mail&outcome=failed": 1} {
		out := call("GET", "/admin/notify/records"+query, nil, 200)
		if out["total"] != want {
			listed, _ := json.Marshal(out["items"])
			t.Fatalf("%s: %v, not %v: %s", query, out["total"], want, listed)
		}
	}
	paged := call("GET", "/admin/notify/records?page_size=4&page=3", nil, 200)
	if len(paged["items"].([]any)) != 1 || paged["total_pages"] != 3.0 {
		t.Fatal(paged)
	}
	call("GET", "/admin/notify/records?from=yesterday", nil, 400)
	detail := call("GET", "/admin/notify/records/"+jsonNumber(float64(d.ID)), nil, 200)
	if detail["member"] != admin || len(detail["results"].([]any)) != 1 {
		t.Fatal(detail)
	}
	call("GET", "/admin/notify/records/999999", nil, 404)

	// Nothing of it names a token, an address or a chat.
	shown, _ := json.Marshal([]any{call("GET", "/admin/notify/bindings", nil, 200), records, detail})
	for _, secret := range []string{"SSSS", "HHHH", "987654321", "/push/", "@example.test", "p256dh", "endpoint", "fingerprint", "target", "recipient"} {
		if strings.Contains(string(shown), secret) {
			t.Fatalf("%s shows in %s", secret, shown)
		}
	}

	// Nobody else gets in.
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	for _, path := range []string{"GET /admin/notify/bindings", "GET /admin/notify/records", "GET /admin/notify/records/1", "POST /admin/notify/bindings/discord/" + hookID + "/stop",
		"POST /admin/notify/bindings/discord/" + hookID + "/test", "PUT /notify/telegram-bot", "DELETE /notify/telegram-bot"} {
		method, at, _ := strings.Cut(path, " ")
		call(method, at, map[string]any{}, 403)
	}
	if len(stand.posts(hookPath)) != 1 {
		t.Fatal("a member's test went out")
	}
}
