package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"twstock/internal/notify"
	"twstock/internal/realtime"
)

// chatStandIn is Telegram's Bot API and Discord's webhooks: the bots whose
// tokens it knows, what each bot was sent and each webhook received.
type chatStandIn struct {
	mu       sync.Mutex
	tokens   map[string]bool
	updates  map[string][]map[string]any
	sent     map[string][]map[string]any
	hooks    map[string][]map[string]any
	blocked  map[string]bool
	deadHook string
	// refuseFiles, when set, is how both answer a message with a file.
	refuseFiles int
	// onUpdates, when set, adds updates a bot reads (the site preview's
	// member pressing 開始 at once).
	onUpdates func(token string) []map[string]any
}

func (c *chatStandIn) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	body := map[string]any{}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
		// A file: its name and bytes beside the message's own fields.
		_ = r.ParseMultipartForm(32 << 20)
		for k, v := range r.MultipartForm.Value {
			body[k] = v[0]
		}
		if raw, ok := body["payload_json"].(string); ok {
			delete(body, "payload_json")
			_ = json.Unmarshal([]byte(raw), &body)
		}
		for field, files := range r.MultipartForm.File {
			file, _ := files[0].Open()
			data, _ := io.ReadAll(file)
			body["file_field"], body["file_name"], body["file_type"], body["file"] = field, files[0].Filename, files[0].Header.Get("Content-Type"), data
		}
	} else {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
	}
	answer := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	if strings.HasPrefix(r.URL.Path, "/api/webhooks/") {
		if strings.Contains(r.URL.Path, c.deadHook) {
			answer(404, map[string]any{"message": "Unknown Webhook", "code": 10015})
			return
		}
		if r.Method == http.MethodGet {
			answer(200, map[string]any{"name": "股票頻道", "channel_id": "1"})
			return
		}
		if body["file"] != nil && c.refuseFiles != 0 {
			answer(c.refuseFiles, map[string]any{"message": "Request entity too large", "code": 40005})
			return
		}
		c.hooks[r.URL.Path] = append(c.hooks[r.URL.Path], body)
		answer(200, map[string]any{"id": "1"})
		return
	}
	token, method, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/bot"), "/")
	if !c.tokens[token] {
		answer(401, map[string]any{"ok": false, "error_code": 401, "description": "Unauthorized"})
		return
	}
	switch method {
	case "getMe":
		answer(200, map[string]any{"ok": true, "result": map[string]any{"id": len(token), "is_bot": true, "username": "twstock_test_bot", "first_name": "暮盤"}})
	case "getUpdates":
		offset, _ := body["offset"].(float64)
		if c.onUpdates != nil {
			for _, u := range c.onUpdates(token) {
				u["update_id"] = float64(len(c.updates[token]) + 100)
				c.updates[token] = append(c.updates[token], u)
			}
		}
		out := []map[string]any{}
		for _, u := range c.updates[token] {
			if u["update_id"].(float64) >= offset {
				out = append(out, u)
			}
		}
		answer(200, map[string]any{"ok": true, "result": out})
	case "getChat":
		answer(200, map[string]any{"ok": true, "result": map[string]any{"id": 8888, "type": "private", "first_name": "會員"}})
	case "sendMessage", "sendDocument":
		if method == "sendDocument" && c.refuseFiles != 0 {
			answer(c.refuseFiles, map[string]any{"ok": false, "error_code": c.refuseFiles, "description": "Request Entity Too Large"})
			return
		}
		chat, ok := body["chat_id"].(string)
		if !ok {
			chat = jsonNumber(body["chat_id"].(float64))
		}
		c.sent[chat] = append(c.sent[chat], body)
		if c.blocked[chat] {
			answer(403, map[string]any{"ok": false, "error_code": 403, "description": "Forbidden: bot was blocked by the user"})
			return
		}
		answer(200, map[string]any{"ok": true, "result": map[string]any{"message_id": 1}})
	default:
		answer(404, map[string]any{"ok": false, "error_code": 404, "description": "Not Found"})
	}
}

func (c *chatStandIn) push(token string, update map[string]any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	update["update_id"] = float64(len(c.updates[token]) + 100)
	c.updates[token] = append(c.updates[token], update)
}

func (c *chatStandIn) messages(chat string) []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any{}, c.sent[chat]...)
}

func (c *chatStandIn) posts(path string) []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any{}, c.hooks[path]...)
}

func TestNotifyTelegramAndDiscord(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	pineNotifyMarket(t, f)
	ctx := context.Background()
	call := func(method, path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if status != want {
			t.Fatalf("%s %s: %d %v", method, path, status, out)
		}
		return out
	}
	siteToken, ownToken := "1111111:"+strings.Repeat("S", 35), "2222222:"+strings.Repeat("O", 35)
	stand := &chatStandIn{tokens: map[string]bool{siteToken: true, ownToken: true}, updates: map[string][]map[string]any{},
		sent: map[string][]map[string]any{}, hooks: map[string][]map[string]any{}, blocked: map[string]bool{}, deadHook: "/404000000/"}
	srv := httptest.NewServer(stand)
	defer srv.Close()
	f.app.NotifyMessenger = &notify.Messenger{TelegramAPI: srv.URL, DiscordAPI: srv.URL, Vault: f.app.Vault, Origin: "https://stock.example", Client: srv.Client()}

	channels := call("GET", "/notify/channels", nil, 200)
	if len(channels["items"].([]any)) != 0 || channels["site_bot"].(map[string]any)["available"] != false || channels["list_max"] != float64(notify.ListMax) {
		t.Fatal(channels)
	}
	call("POST", "/notify/channels/telegram/link", nil, 409)

	// The administrator sets the site's bot; Telegram checks the token first.
	call("PUT", "/notify/telegram-bot", map[string]any{"token": "not a token"}, 400)
	if out := call("PUT", "/notify/telegram-bot", map[string]any{"token": "3333333:" + strings.Repeat("X", 35)}, 400); out["error"] == nil || !strings.Contains(out["error"].(string), "權杖無效") {
		t.Fatal(out)
	}
	if bot := call("PUT", "/notify/telegram-bot", map[string]any{"token": siteToken}, 200); bot["username"] != "twstock_test_bot" {
		t.Fatal(bot)
	}
	var stored string
	f.app.S.DB.QueryRow(ctx, `SELECT value::text FROM settings WHERE key='telegram-bot'`).Scan(&stored)
	if stored == "" || strings.Contains(stored, "SSSS") {
		t.Fatal("the site bot's token is kept in the clear")
	}

	// A member links a chat: the code opens the bot, its /start links it.
	link := call("POST", "/notify/channels/telegram/link", nil, 201)
	code := link["code"].(string)
	if link["url"] != "https://t.me/twstock_test_bot?start="+code {
		t.Fatal(link)
	}
	if state := call("GET", "/notify/channels/telegram/link/"+code, nil, 200); state["state"] != "pending" {
		t.Fatal(state)
	}
	stand.push(siteToken, map[string]any{"message": map[string]any{"text": "/start " + code, "chat": map[string]any{"id": 5551, "type": "private", "first_name": "小明"}}})
	stand.push(siteToken, map[string]any{"message": map[string]any{"text": "/start nosuchcode", "chat": map[string]any{"id": 6000, "type": "private"}}})
	stand.push(siteToken, map[string]any{"message": map[string]any{"text": "/start " + code, "chat": map[string]any{"id": -7000, "type": "group", "title": "群組"}}})
	state := call("GET", "/notify/channels/telegram/link/"+code, nil, 200)
	if state["state"] != "linked" || state["channel"].(map[string]any)["label"] != "Telegram・小明" || state["channel"].(map[string]any)["via"] != "site" {
		t.Fatal(state)
	}
	if got := stand.messages("5551"); len(got) != 1 || !strings.HasPrefix(got[0]["text"].(string), "已連結暮盤通知") {
		t.Fatal(got)
	}
	if len(stand.messages("6000")) != 1 || len(stand.messages("-7000")) != 1 {
		t.Fatal("a wrong code or a group was not answered")
	}
	// The updates are read once.
	call("GET", "/notify/channels/telegram/link/"+code, nil, 200)
	if len(stand.messages("5551")) != 1 {
		t.Fatal("an update was read twice")
	}

	// The member's own bot: the chats it heard from, then one of them.
	stand.push(ownToken, map[string]any{"message": map[string]any{"text": "hi", "chat": map[string]any{"id": 8888, "type": "private", "first_name": "會員"}}})
	chats := call("POST", "/notify/channels/telegram/chats", map[string]any{"token": ownToken}, 200)
	if list := chats["chats"].([]any); len(list) != 1 || list[0].(map[string]any)["id"] != "8888" || chats["bot"].(map[string]any)["username"] != "twstock_test_bot" {
		t.Fatal(chats)
	}
	call("POST", "/notify/channels/telegram", map[string]any{"token": ownToken, "chat_id": "not a chat"}, 400)
	own := call("POST", "/notify/channels/telegram", map[string]any{"token": ownToken, "chat_id": "8888"}, 201)
	if own["via"] != "own" || !strings.HasPrefix(own["label"].(string), "Telegram・會員") {
		t.Fatal(own)
	}
	call("POST", "/notify/channels/telegram", map[string]any{"token": ownToken, "chat_id": "8888"}, 409)

	// Discord: the stand-in's address only (Discord's own hosts in production),
	// read once to prove the webhook is there.
	hookPath := "/api/webhooks/123456789012345678/" + strings.Repeat("H", 68)
	call("POST", "/notify/channels/discord", map[string]any{"url": "https://discord.com" + hookPath}, 400)
	call("POST", "/notify/channels/discord", map[string]any{"url": srv.URL + "/api/webhooks/404000000/" + strings.Repeat("H", 68)}, 400)
	hook := call("POST", "/notify/channels/discord", map[string]any{"url": srv.URL + hookPath}, 201)
	if hook["label"] != "Discord・股票頻道" {
		t.Fatal(hook)
	}
	// Neither the page nor the table holds a token or a webhook address.
	listed, _ := json.Marshal(call("GET", "/notify/channels", nil, 200))
	var secrets string
	f.app.S.DB.QueryRow(ctx, `SELECT string_agg(secret||target||hint||label,' ') FROM notify_channels`).Scan(&secrets)
	for _, leak := range []string{"SSSS", "OOOO", "HHHH"} {
		if strings.Contains(string(listed), leak) || strings.Contains(secrets, leak) {
			t.Fatalf("%s shows in %s / %s", leak, listed, secrets)
		}
	}
	hookID := jsonNumber(hook["id"].(float64))
	test := call("POST", "/notify/channels/"+hookID+"/test", nil, 200)
	if test["sent"] != 1.0 || len(stand.posts(hookPath)) != 1 {
		t.Fatal(test)
	}
	embed := stand.posts(hookPath)[0]["embeds"].([]any)[0].(map[string]any)
	if embed["title"] != "測試通知" || !strings.Contains(embed["description"].(string), "Discord・股票頻道") {
		t.Fatal(embed)
	}

	// A rule picks its channels: Telegram and Discord, not the browsers.
	scope := map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "include_etf": false, "watch_only": false,
		"sort": map[string]any{"field": "change_rate"}, "descending": true,
		"condition": map[string]any{"op": "gt", "left": map[string]any{"field": "change_rate"}, "right": map[string]any{"value": 0.05}}}
	rule := map[string]any{"name": "急漲", "enabled": true, "definition": scope, "interval_minutes": 5, "start_time": "09:00", "end_time": "13:30",
		"title_template": "{規則名稱}", "body_template": "{時間} 新符合 {檔數} 檔：{名單}"}
	for _, bad := range [][]string{{}, {"line"}} {
		rule["channels"] = bad
		call("POST", "/notify/rules", rule, 400)
	}
	rule["channels"] = []string{"discord", "telegram", "telegram"}
	created := call("POST", "/notify/rules", rule, 201)
	if kinds, _ := json.Marshal(created["channels"]); string(kinds) != `["telegram","discord"]` {
		t.Fatal(created)
	}

	var prev2330, prev2317 float64
	if err := f.app.S.DB.QueryRow(ctx, `SELECT max(close) FILTER (WHERE symbol='2330'),max(close) FILTER (WHERE symbol='2317') FROM prices WHERE date='2026-03-02'`).Scan(&prev2330, &prev2317); err != nil {
		t.Fatal(err)
	}
	quote := func(symbol, name string, prev, close float64, at time.Time) {
		t.Helper()
		f.sql(t, `INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) VALUES($1,'2026-03-03',$2,$2,
			jsonb_build_object('symbol',$1::text,'name',$3::text,'market','twse','kind','stock','trading_date','2026-03-03','source_time',$2::timestamptz,
			'open',$4::float8,'high',greatest($4::float8,$5::float8),'low',least($4::float8,$5::float8),'close',$5::float8,'change',$5::float8-$4::float8,
			'total_volume',5000000,'total_amount',$5::float8*5000000))
			ON CONFLICT (symbol) DO UPDATE SET trading_date=excluded.trading_date,source_time=excluded.source_time,fetched_at=excluded.fetched_at,payload=excluded.payload`,
			symbol, at, name, prev, close)
	}
	at := func(clock string) time.Time {
		t, _ := time.ParseInLocation("2006-01-02 15:04:05", "2026-03-03 "+clock, realtime.Taipei)
		return t
	}
	quote("2330", "台積電", prev2330, prev2330*1.08, at("10:00:00"))
	quote("2317", "鴻海", prev2317, prev2317, at("10:00:00"))
	worker := &notify.Worker{S: f.app.S, Vault: f.app.Vault, Messenger: f.app.NotifyMessenger, Parallel: 2}
	scans, err := worker.Tick(ctx, at("10:00:05"))
	if err != nil || len(scans) != 1 || scans[0].New != 1 || scans[0].Delivery == 0 {
		t.Fatalf("%+v %v", scans, err)
	}
	link10 := "https://stock.example/?notify_delivery=" + jsonNumber(float64(scans[0].Delivery))
	for _, chat := range []string{"5551", "8888"} {
		got := stand.messages(chat)
		text := got[len(got)-1]["text"].(string)
		if !strings.Contains(text, "<b>急漲</b>") || !strings.Contains(text, "新符合 1 檔：\n2330 台積電") || !strings.Contains(text, link10) || got[len(got)-1]["parse_mode"] != "HTML" {
			t.Fatalf("%s: %s", chat, text)
		}
	}
	posted := stand.posts(hookPath)
	if len(posted) != 2 {
		t.Fatal(posted)
	}
	embed = posted[1]["embeds"].([]any)[0].(map[string]any)
	if embed["url"] != link10 || !strings.Contains(embed["description"].(string), "2330 台積電") {
		t.Fatal(embed)
	}

	// A chat that blocked the bot is switched off; the others still get it.
	stand.mu.Lock()
	stand.blocked["8888"] = true
	stand.mu.Unlock()
	quote("2330", "台積電", prev2330, prev2330*1.09, at("10:05:00"))
	quote("2317", "鴻海", prev2317, prev2317*1.09, at("10:05:00"))
	scans, err = worker.Tick(ctx, at("10:05:05"))
	if err != nil || len(scans) != 1 || scans[0].New != 1 {
		t.Fatalf("%+v %v", scans, err)
	}
	detail := call("GET", "/notify/deliveries/"+jsonNumber(float64(scans[0].Delivery)), nil, 200)
	if detail["sent"] != 2.0 || detail["failed"] != 1.0 {
		t.Fatal(detail)
	}
	var disabled bool
	var reason string
	f.app.S.DB.QueryRow(ctx, `SELECT disabled_at IS NOT NULL,last_error FROM notify_channels WHERE via='own'`).Scan(&disabled, &reason)
	if !disabled || reason != "這個聊天室封鎖了機器人" {
		t.Fatalf("%v %q", disabled, reason)
	}

	// Removing a channel, and the site's bot.
	call("DELETE", "/notify/channels/"+hookID, nil, 200)
	call("DELETE", "/notify/channels/"+hookID, nil, 404)
	call("DELETE", "/notify/telegram-bot", nil, 200)
	if site := call("GET", "/notify/channels", nil, 200)["site_bot"].(map[string]any); site["available"] != false {
		t.Fatal(site)
	}
	call("POST", "/notify/channels/telegram/link", nil, 409)
}
