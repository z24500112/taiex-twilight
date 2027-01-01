package notify

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"twstock/internal/security"
	"twstock/internal/store"
)

// The kinds a rule sends to (user, 2026-12-19: each rule picks its own).
const (
	KindBrowser  = "browser"
	KindTelegram = "telegram"
	KindDiscord  = "discord"
	// MaxChannels is how many Telegram chats and Discord webhooks a member keeps.
	MaxChannels = 10
	// ListMax is how many of a push's stocks a Telegram or Discord message
	// lists (user, 2026-12-19: the full list, up to 30).
	ListMax = 30

	botSetting     = "telegram-bot"
	botPurpose     = "telegram-bot:v1"
	channelPurpose = "notify-channel:v1"
	// linkLock serialises reading the site bot's updates.
	linkLock    = 7712371
	LinkMinutes = 10
)

// Kinds are the kinds in the order a rule lists them.
var Kinds = []string{KindBrowser, KindTelegram, KindDiscord}

// NormalizeKinds keeps each known kind once, in Kinds' order.
func NormalizeKinds(in []string) ([]string, error) {
	seen := map[string]bool{}
	for _, k := range in {
		if k != KindBrowser && k != KindTelegram && k != KindDiscord {
			return nil, fmt.Errorf("不支援的通知管道「%s」", k)
		}
		seen[k] = true
	}
	out := []string{}
	for _, k := range Kinds {
		if seen[k] {
			out = append(out, k)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("至少要選一個通知管道")
	}
	return out, nil
}

// Messenger sends to Telegram (the Bot API) and Discord (webhooks).
type Messenger struct {
	Client *http.Client
	// TelegramAPI is the Bot API's address, https://api.telegram.org when empty.
	TelegramAPI string
	// DiscordAPI, when set, is the only address a webhook may have (tests);
	// otherwise only Discord's own hosts are taken.
	DiscordAPI string
	Vault      *security.Vault
	// Origin is the site's public address: the message links to the delivery
	// when it is one another device can open.
	Origin string
}

func (m *Messenger) client() *http.Client {
	if m.Client != nil {
		return m.Client
	}
	return &http.Client{Timeout: 20 * time.Second}
}

// uploader is client with the time a file takes.
func (m *Messenger) uploader() *http.Client {
	if m.Client != nil {
		return m.Client
	}
	return &http.Client{Timeout: 90 * time.Second}
}

// Attachment is a file a message brings.
type Attachment struct {
	Name string
	Type string
	Data []byte
}

// form is a multipart body of fields and one file.
func form(fields map[string]string, name string, file Attachment) (io.Reader, string, error) {
	var b bytes.Buffer
	w := multipart.NewWriter(&b)
	for k, v := range fields {
		if err := w.WriteField(k, v); err != nil {
			return nil, "", err
		}
	}
	h := textproto.MIMEHeader{}
	h.Set("Content-Disposition", multipart.FileContentDisposition(name, file.Name))
	h.Set("Content-Type", file.Type)
	part, err := w.CreatePart(h)
	if err == nil {
		_, err = part.Write(file.Data)
	}
	if err == nil {
		err = w.Close()
	}
	return &b, w.FormDataContentType(), err
}

// SendError is a refusal from Telegram or Discord. Gone says the chat or the
// webhook is no longer there to take messages.
type SendError struct {
	Status     int
	Message    string
	Gone       bool
	RetryAfter time.Duration
}

func (e *SendError) Error() string { return e.Message }

// quiet drops the address from a transport error: it holds the bot token or
// the webhook's own token.
func quiet(service string, err error) error {
	var u *url.Error
	if errors.As(err, &u) {
		err = u.Err
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return &SendError{Message: "連線 " + service + " 逾時"}
	}
	return &SendError{Message: "連不上 " + service + "：" + err.Error()}
}

// Bot is a Telegram bot as getMe answers.
type Bot struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Name     string `json:"first_name"`
}

// Chat is a Telegram chat a bot can write to.
type Chat struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Type  string `json:"type"`
}

var (
	botToken = regexp.MustCompile(`^[0-9]{5,16}:[A-Za-z0-9_-]{30,64}$`)
	chatID   = regexp.MustCompile(`^(-?[0-9]{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$`)
)

// CheckBotToken says what is wrong with a pasted bot token.
func CheckBotToken(token string) error {
	if !botToken.MatchString(token) {
		return fmt.Errorf("機器人權杖格式不對：應像「123456789:AA…」，由 BotFather 建立機器人時提供")
	}
	return nil
}

func (m *Messenger) telegram(ctx context.Context, token, method string, body, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return m.telegramCall(ctx, m.client(), token, method, bytes.NewReader(raw), "application/json", out)
}

// telegramFile sends a document with fields beside it.
func (m *Messenger) telegramFile(ctx context.Context, token string, fields map[string]string, file Attachment) error {
	body, kind, err := form(fields, "document", file)
	if err != nil {
		return err
	}
	return m.telegramCall(ctx, m.uploader(), token, "sendDocument", body, kind, nil)
}

func (m *Messenger) telegramCall(ctx context.Context, client *http.Client, token, method string, body io.Reader, kind string, out any) error {
	base := strings.TrimRight(m.TelegramAPI, "/")
	if base == "" {
		base = "https://api.telegram.org"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/bot"+token+"/"+method, body)
	if err != nil {
		return &SendError{Message: "Telegram 位址無效"}
	}
	req.Header.Set("Content-Type", kind)
	res, err := client.Do(req)
	if err != nil {
		return quiet("Telegram", err)
	}
	defer res.Body.Close()
	var r struct {
		OK          bool            `json:"ok"`
		Result      json.RawMessage `json:"result"`
		Description string          `json:"description"`
		ErrorCode   int             `json:"error_code"`
		Parameters  struct {
			RetryAfter int `json:"retry_after"`
		} `json:"parameters"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&r); err != nil {
		return &SendError{Status: res.StatusCode, Message: fmt.Sprintf("Telegram 回應無法解讀（%d）", res.StatusCode)}
	}
	if !r.OK {
		status := r.ErrorCode
		if status == 0 {
			status = res.StatusCode
		}
		return &SendError{Status: status, Message: telegramReason(status, r.Description), RetryAfter: time.Duration(r.Parameters.RetryAfter) * time.Second}
	}
	if out != nil {
		return json.Unmarshal(r.Result, out)
	}
	return nil
}

// telegramReason says a Bot API refusal in the page's words.
func telegramReason(status int, description string) string {
	d := strings.ToLower(description)
	switch {
	case status == 401 || strings.Contains(d, "unauthorized"):
		return "機器人權杖無效或已被撤銷"
	case strings.Contains(d, "blocked by the user"):
		return "這個聊天室封鎖了機器人"
	case strings.Contains(d, "kicked") || strings.Contains(d, "not a member"):
		return "機器人已被移出群組或頻道"
	case strings.Contains(d, "chat not found"):
		return "找不到聊天室：請先在 Telegram 傳一則訊息給機器人（群組或頻道請先把機器人加入）"
	case strings.Contains(d, "webhook is active"):
		return "這個機器人設定了 Webhook，無法讀取訊息：請改用只給本站使用的機器人"
	case strings.Contains(d, "terminated by other getupdates"):
		return "另一個程式正在讀取這個機器人的訊息：請改用只給本站使用的機器人"
	case status == 403:
		return "機器人沒有權限傳訊息到這個聊天室"
	case status == 429:
		return "傳送太頻繁，Telegram 要求稍後再試"
	}
	return fmt.Sprintf("Telegram 拒絕（%d）：%s", status, description)
}

// GetMe checks a bot token and names its bot.
func (m *Messenger) GetMe(ctx context.Context, token string) (Bot, error) {
	if err := CheckBotToken(token); err != nil {
		return Bot{}, err
	}
	var b Bot
	err := m.telegram(ctx, token, "getMe", struct{}{}, &b)
	if err == nil && b.Username == "" {
		err = &SendError{Message: "這個權杖不屬於機器人"}
	}
	return b, err
}

type update struct {
	ID      int64 `json:"update_id"`
	Message *struct {
		Text string `json:"text"`
		Chat struct {
			ID        int64  `json:"id"`
			Type      string `json:"type"`
			Title     string `json:"title"`
			Username  string `json:"username"`
			FirstName string `json:"first_name"`
			LastName  string `json:"last_name"`
		} `json:"chat"`
	} `json:"message"`
	ChannelPost *struct {
		Chat struct {
			ID       int64  `json:"id"`
			Type     string `json:"type"`
			Title    string `json:"title"`
			Username string `json:"username"`
		} `json:"chat"`
	} `json:"channel_post"`
	MyChatMember *struct {
		Chat struct {
			ID        int64  `json:"id"`
			Type      string `json:"type"`
			Title     string `json:"title"`
			Username  string `json:"username"`
			FirstName string `json:"first_name"`
		} `json:"chat"`
	} `json:"my_chat_member"`
}

func chatName(title, username, first, last string) string {
	if title != "" {
		return title
	}
	if name := strings.TrimSpace(first + " " + last); name != "" {
		return name
	}
	if username != "" {
		return "@" + username
	}
	return ""
}

// RecentChats lists the chats a member's own bot has heard from, so the page
// can offer them instead of asking for a chat id. The updates stay unread.
func (m *Messenger) RecentChats(ctx context.Context, token string) (Bot, []Chat, error) {
	bot, err := m.GetMe(ctx, token)
	if err != nil {
		return bot, nil, err
	}
	var updates []update
	if err := m.telegram(ctx, token, "getUpdates", map[string]any{"limit": 100, "timeout": 0,
		"allowed_updates": []string{"message", "channel_post", "my_chat_member"}}, &updates); err != nil {
		return bot, nil, err
	}
	seen := map[string]bool{}
	chats := []Chat{}
	add := func(id int64, kind, name string) {
		key := strconv.FormatInt(id, 10)
		if id == 0 || seen[key] {
			return
		}
		seen[key] = true
		chats = append(chats, Chat{ID: key, Title: name, Type: kind})
	}
	for i := len(updates) - 1; i >= 0; i-- {
		u := updates[i]
		switch {
		case u.Message != nil:
			c := u.Message.Chat
			add(c.ID, c.Type, chatName(c.Title, c.Username, c.FirstName, c.LastName))
		case u.ChannelPost != nil:
			c := u.ChannelPost.Chat
			add(c.ID, c.Type, chatName(c.Title, c.Username, "", ""))
		case u.MyChatMember != nil:
			c := u.MyChatMember.Chat
			add(c.ID, c.Type, chatName(c.Title, c.Username, c.FirstName, ""))
		}
	}
	return bot, chats, nil
}

var discordHook = regexp.MustCompile(`^/api(?:/v[0-9]+)?/webhooks/([0-9]{5,25})/([A-Za-z0-9_-]{20,120})$`)

// CheckWebhook takes a pasted Discord webhook address: Discord's own hosts
// only (the server fetches it), https, the webhook's id and token, and at
// most a thread_id.
func (m *Messenger) CheckWebhook(raw string) (string, error) {
	bad := fmt.Errorf("Webhook 網址格式不對：請在 Discord 頻道的「編輯頻道 › 整合 › Webhook」按「複製 Webhook 網址」後貼上")
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil || u.Fragment != "" {
		return "", bad
	}
	if m.DiscordAPI != "" {
		base, err := url.Parse(m.DiscordAPI)
		if err != nil || u.Scheme != base.Scheme || u.Host != base.Host {
			return "", bad
		}
	} else {
		switch u.Host {
		case "discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com":
		default:
			return "", bad
		}
		if u.Scheme != "https" {
			return "", bad
		}
	}
	if !discordHook.MatchString(u.Path) {
		return "", bad
	}
	q := url.Values{}
	for key, values := range u.Query() {
		if key != "thread_id" || len(values) != 1 || !regexp.MustCompile(`^[0-9]{5,25}$`).MatchString(values[0]) {
			return "", bad
		}
		q.Set(key, values[0])
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func (m *Messenger) discord(ctx context.Context, method, hook string, body, out any) error {
	if body == nil {
		return m.discordCall(ctx, m.client(), method, hook, nil, "", out)
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return m.discordCall(ctx, m.client(), method, hook, bytes.NewReader(raw), "application/json", out)
}

// discordFile posts a message with a file under it.
func (m *Messenger) discordFile(ctx context.Context, hook string, message any, file Attachment) error {
	raw, err := json.Marshal(message)
	if err != nil {
		return err
	}
	body, kind, err := form(map[string]string{"payload_json": string(raw)}, "files[0]", file)
	if err != nil {
		return err
	}
	return m.discordCall(ctx, m.uploader(), http.MethodPost, hook, body, kind, nil)
}

func (m *Messenger) discordCall(ctx context.Context, client *http.Client, method, hook string, reader io.Reader, kind string, out any) error {
	target := hook
	if method == http.MethodPost {
		u, _ := url.Parse(hook)
		q := u.Query()
		q.Set("wait", "true")
		u.RawQuery = q.Encode()
		target = u.String()
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return &SendError{Message: "Webhook 網址無效"}
	}
	if kind != "" {
		req.Header.Set("Content-Type", kind)
	}
	res, err := client.Do(req)
	if err != nil {
		return quiet("Discord", err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode/100 == 2 {
		if out != nil && len(raw) > 0 {
			return json.Unmarshal(raw, out)
		}
		return nil
	}
	var r struct {
		Message    string  `json:"message"`
		Code       int     `json:"code"`
		RetryAfter float64 `json:"retry_after"`
	}
	_ = json.Unmarshal(raw, &r)
	e := &SendError{Status: res.StatusCode}
	switch {
	case res.StatusCode == 404 || r.Code == 10015:
		e.Message, e.Gone = "這個 Webhook 已被刪除", true
	case res.StatusCode == 401 || res.StatusCode == 403:
		e.Message, e.Gone = "Webhook 的權杖無效", true
	case res.StatusCode == 429:
		e.Message = "傳送太頻繁，Discord 要求稍後再試"
		after := r.RetryAfter
		if after == 0 {
			after, _ = strconv.ParseFloat(res.Header.Get("Retry-After"), 64)
		}
		e.RetryAfter = time.Duration(after * float64(time.Second))
	default:
		e.Message = fmt.Sprintf("Discord 拒絕（%d）：%s", res.StatusCode, r.Message)
	}
	return e
}

// WebhookName reads a webhook's name, which also proves it exists.
func (m *Messenger) WebhookName(ctx context.Context, hook string) (string, error) {
	var info struct {
		Name string `json:"name"`
	}
	err := m.discord(ctx, http.MethodGet, hook, nil, &info)
	return info.Name, err
}

// Text is one Telegram or Discord message: the rule's title and body, the
// new stocks in the rule's order (up to ListMax) and the link to the list.
type Text struct {
	Title string
	Body  string
	Lines []string
	More  int
	Link  string
	At    time.Time
	// Task: the link leads to a finished task's result, not a list of stocks.
	Task bool
	// Note is a line under the body: why the file is not here.
	Note string
	// Account: it is about who gets into the account.
	Account bool
}

// grouped writes v with thousands separators and no trailing zeros.
func grouped(v float64) string {
	s := strconv.FormatFloat(v, 'f', -1, 64)
	sign := ""
	if strings.HasPrefix(s, "-") {
		sign, s = "-", s[1:]
	}
	whole, frac, _ := strings.Cut(s, ".")
	for i := len(whole) - 3; i > 0; i -= 3 {
		whole = whole[:i] + "," + whole[i:]
	}
	if frac != "" {
		whole += "." + frac
	}
	return sign + whole
}

// HitLine is one stock of a message: code, name, price and change.
func HitLine(h Hit) string {
	parts := []string{strings.TrimSpace(h.Symbol + " " + h.Name)}
	if h.Close != nil {
		parts = append(parts, grouped(*h.Close))
	}
	if h.ChangeRate != nil {
		parts = append(parts, fmt.Sprintf("%+.2f%%", *h.ChangeRate*100))
	}
	return strings.Join(parts, "　")
}

// publicLink is the delivery's address when origin is one a phone can open.
func publicLink(origin string, id int64) string {
	u, err := url.Parse(strings.TrimRight(origin, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	switch host := u.Hostname(); {
	case host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "127.0.0.1" || host == "::1":
		return ""
	}
	return u.Scheme + "://" + u.Host + strings.TrimRight(u.Path, "/") + "/?notify_delivery=" + strconv.FormatInt(id, 10)
}

// TextOf is what a delivery says on Telegram and Discord.
func TextOf(d Delivery, origin string) Text {
	t := Text{Title: d.Title, Body: d.Body, Link: publicLink(origin, d.ID), At: d.DataAt, Task: d.Task != nil, Account: d.Task != nil && (d.Task.Kind == KindAI || d.Task.Kind == KindPasskey)}
	for i, h := range d.Hits {
		if i == ListMax {
			t.More = len(d.Hits) - ListMax
			break
		}
		t.Lines = append(t.Lines, HitLine(h))
	}
	return t
}

// cut keeps at most n characters.
func cut(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	r := []rune(s)
	return string(r[:n-1]) + "…"
}

// bodyMax is as long as a message's body is written: 處置股推論 describes each
// stock in it.
const bodyMax = 1500

// TelegramText is t as a Bot API message in HTML, within its 4,096 characters.
func TelegramText(t Text) string {
	build := func(lines []string, more int) string {
		var b strings.Builder
		b.WriteString("<b>" + html.EscapeString(cut(t.Title, 200)) + "</b>")
		if t.Body != "" {
			b.WriteString("\n" + html.EscapeString(cut(t.Body, bodyMax)))
		}
		if t.Note != "" {
			b.WriteString("\n" + html.EscapeString(cut(t.Note, 200)))
		}
		if len(lines) > 0 {
			b.WriteString("\n\n新符合 " + strconv.Itoa(len(lines)+more) + " 檔：")
			for _, line := range lines {
				b.WriteString("\n" + html.EscapeString(line))
			}
		}
		if more > 0 {
			b.WriteString("\n另有 " + strconv.Itoa(more) + " 檔，完整名單在網站的通知紀錄。")
		}
		if t.Link != "" {
			label := "在網站查看完整名單"
			if t.Task {
				label = "在網站查看結果"
			}
			if t.Account {
				label = "在網站查看"
			}
			b.WriteString("\n\n<a href=\"" + html.EscapeString(t.Link) + "\">" + label + "</a>")
		}
		return b.String()
	}
	lines, more := t.Lines, t.More
	for {
		s := build(lines, more)
		if utf8.RuneCountInString(s) <= 4096 || len(lines) == 0 {
			return s
		}
		lines, more = lines[:len(lines)-1], more+1
	}
}

// DiscordMessage is t as a webhook message: one embed, nobody mentioned.
func DiscordMessage(t Text) map[string]any {
	build := func(lines []string, more int) string {
		parts := []string{}
		if t.Body != "" {
			parts = append(parts, cut(t.Body, bodyMax))
		}
		if t.Note != "" {
			parts = append(parts, cut(t.Note, 200))
		}
		if len(lines) > 0 {
			list := "**新符合 " + strconv.Itoa(len(lines)+more) + " 檔**"
			for _, line := range lines {
				list += "\n" + line
			}
			if more > 0 {
				list += "\n另有 " + strconv.Itoa(more) + " 檔，完整名單在網站的通知紀錄。"
			}
			parts = append(parts, list)
		}
		return strings.Join(parts, "\n\n")
	}
	lines, more := t.Lines, t.More
	description := build(lines, more)
	for utf8.RuneCountInString(description) > 4000 && len(lines) > 0 {
		lines, more = lines[:len(lines)-1], more+1
		description = build(lines, more)
	}
	footer := "暮盤・盤中通知"
	if t.Task {
		footer = "暮盤・任務通知"
	}
	if t.Account {
		footer = "暮盤・帳號通知"
	}
	embed := map[string]any{"title": cut(t.Title, 250), "description": description, "color": 0xC9A227,
		"footer": map[string]any{"text": footer}}
	if t.Link != "" {
		embed["url"] = t.Link
	}
	if !t.At.IsZero() {
		embed["timestamp"] = t.At.UTC().Format(time.RFC3339)
	}
	return map[string]any{"username": "暮盤通知", "embeds": []any{embed}, "allowed_mentions": map[string]any{"parse": []string{}}}
}

// channel is a member's Telegram chat or Discord webhook, ready to send to.
type channel struct {
	ID     int64
	Kind   string
	Via    string
	Label  string
	Secret string
	Target string
}

func fingerprint(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:])
}

// siteBot is the site's bot token and where its updates were read up to.
func (m *Messenger) siteBot(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, lock bool) (token string, bot Bot, offset int64, ok bool, err error) {
	query := `SELECT coalesce(value->>'token',''),coalesce(value->>'username',''),coalesce((value->>'id')::bigint,0),coalesce((value->>'offset')::bigint,0) FROM settings WHERE key=$1`
	if lock {
		query += ` FOR UPDATE`
	}
	var sealed string
	err = q.QueryRow(ctx, query, botSetting).Scan(&sealed, &bot.Username, &bot.ID, &offset)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && sealed == "" {
		return "", bot, 0, false, nil
	}
	if err != nil {
		return "", bot, 0, false, err
	}
	if m.Vault == nil {
		return "", bot, 0, false, fmt.Errorf("缺少加密金鑰，無法使用 Telegram 機器人")
	}
	raw, err := m.Vault.DecryptFor(sealed, botPurpose)
	if err != nil {
		return "", bot, 0, false, fmt.Errorf("無法解開 Telegram 機器人權杖")
	}
	return string(raw), bot, offset, true, nil
}

// SiteBot is the site's bot, when one is set.
func (m *Messenger) SiteBot(ctx context.Context, s *store.Store) (Bot, bool, error) {
	_, bot, _, ok, err := m.siteBot(ctx, s.DB, false)
	return bot, ok, err
}

// SetSiteBot checks token with Telegram and keeps it sealed as the site's bot.
func (m *Messenger) SetSiteBot(ctx context.Context, s *store.Store, token string) (Bot, error) {
	if m.Vault == nil {
		return Bot{}, fmt.Errorf("缺少加密金鑰，無法保存權杖")
	}
	bot, err := m.GetMe(ctx, token)
	if err != nil {
		return bot, err
	}
	sealed, err := m.Vault.EncryptFor(token, botPurpose)
	if err != nil {
		return bot, err
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES($1,jsonb_build_object('token',$2::text,'username',$3::text,'id',$4::bigint,'offset',0))
		ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=now()`, botSetting, sealed, bot.Username, bot.ID)
	return bot, err
}

// DeleteSiteBot forgets the site's bot; the chats linked through it stop.
func DeleteSiteBot(ctx context.Context, s *store.Store) error {
	_, err := s.DB.Exec(ctx, `DELETE FROM settings WHERE key=$1`, botSetting)
	return err
}

// NewLink is a code a member opens the site's bot with, valid LinkMinutes.
func NewLink(ctx context.Context, s *store.Store, userID int64) (string, time.Time, error) {
	var recent int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM notify_telegram_links WHERE user_id=$1 AND created_at>now()-interval '10 minutes'`, userID).Scan(&recent); err != nil {
		return "", time.Time{}, err
	}
	if recent >= 10 {
		return "", time.Time{}, fmt.Errorf("連結碼要得太頻繁，請十分鐘後再試")
	}
	raw := make([]byte, 12)
	if _, err := rand.Read(raw); err != nil {
		return "", time.Time{}, err
	}
	code := base64.RawURLEncoding.EncodeToString(raw)
	var expires time.Time
	if _, err := s.DB.Exec(ctx, `DELETE FROM notify_telegram_links WHERE expires_at<now()-interval '1 day'`); err != nil {
		return "", time.Time{}, err
	}
	err := s.DB.QueryRow(ctx, `INSERT INTO notify_telegram_links(code,user_id,expires_at) VALUES($1,$2,now()+make_interval(mins=>$3)) RETURNING expires_at`,
		code, userID, LinkMinutes).Scan(&expires)
	return code, expires, err
}

// ProcessUpdates reads what was sent to the site's bot: a /start with a
// member's code links that private chat to the member. The bot answers each
// /start. Nothing happens without a site bot.
func (m *Messenger) ProcessUpdates(ctx context.Context, s *store.Store) error {
	type reply struct {
		chat int64
		text string
	}
	replies := []reply{}
	var token string
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1, hashtext(current_schema()))`, linkLock); err != nil {
			return err
		}
		t, _, offset, ok, err := m.siteBot(ctx, tx, true)
		if err != nil || !ok {
			return err
		}
		token = t
		var updates []update
		if err := m.telegram(ctx, token, "getUpdates", map[string]any{"offset": offset, "limit": 100, "timeout": 0, "allowed_updates": []string{"message"}}, &updates); err != nil {
			return err
		}
		next := offset
		for _, u := range updates {
			next = max(next, u.ID+1)
			if u.Message == nil {
				continue
			}
			text := strings.Fields(u.Message.Text)
			if len(text) == 0 || (text[0] != "/start" && !strings.HasPrefix(text[0], "/start@")) {
				continue
			}
			c := u.Message.Chat
			if c.Type != "private" {
				replies = append(replies, reply{c.ID, "請在和機器人的私人對話按「開始」來連結通知。"})
				continue
			}
			if len(text) < 2 {
				replies = append(replies, reply{c.ID, "請從網站的「通知設定 › Telegram 與 Discord」按「連結 Telegram」開啟這個機器人。"})
				continue
			}
			var userID int64
			err := tx.QueryRow(ctx, `SELECT user_id FROM notify_telegram_links WHERE code=$1 AND expires_at>now() AND channel_id IS NULL FOR UPDATE`, text[1]).Scan(&userID)
			if errors.Is(err, pgx.ErrNoRows) {
				replies = append(replies, reply{c.ID, "連結碼無效或已過期，請回到網站的通知設定重新按「連結 Telegram」。"})
				continue
			}
			if err != nil {
				return err
			}
			target := strconv.FormatInt(c.ID, 10)
			fp := fingerprint("site", target)
			var exists bool
			var count int
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM notify_channels WHERE user_id=$1 AND fingerprint=$2),(SELECT count(*) FROM notify_channels WHERE user_id=$1)`, userID, fp).Scan(&exists, &count); err != nil {
				return err
			}
			if !exists && count >= MaxChannels {
				replies = append(replies, reply{c.ID, fmt.Sprintf("已有 %d 個 Telegram／Discord 通知管道，請先在網站移除不用的再連結。", MaxChannels)})
				continue
			}
			label := cut("Telegram・"+chatName("", c.Username, c.FirstName, c.LastName), 120)
			var id int64
			if err := tx.QueryRow(ctx, `INSERT INTO notify_channels(user_id,kind,via,label,target,hint,fingerprint) VALUES($1,'telegram','site',$2,$3,$4,$5)
				ON CONFLICT (user_id,fingerprint) DO UPDATE SET label=excluded.label,disabled_at=NULL,failures=0,last_error='',updated_at=now() RETURNING id`,
				userID, label, target, "網站機器人", fp).Scan(&id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE notify_telegram_links SET channel_id=$2 WHERE code=$1`, text[1], id); err != nil {
				return err
			}
			replies = append(replies, reply{c.ID, "已連結暮盤通知。之後規則勾選 Telegram 時，新符合的股票會傳到這裡。"})
		}
		if next != offset {
			_, err := tx.Exec(ctx, `UPDATE settings SET value=jsonb_set(value,'{offset}',to_jsonb($2::bigint)),updated_at=now() WHERE key=$1`, botSetting, next)
			return err
		}
		return nil
	})
	for _, r := range replies {
		_ = m.telegram(ctx, token, "sendMessage", map[string]any{"chat_id": r.chat, "text": r.text}, nil)
	}
	return err
}

// AddTelegram keeps a chat of the member's own bot: the token is checked with
// Telegram and sealed, the chat must exist for that bot.
func (m *Messenger) AddTelegram(ctx context.Context, s *store.Store, userID int64, token, chat, label string) (int64, error) {
	chat = strings.TrimSpace(chat)
	if !chatID.MatchString(chat) {
		return 0, fmt.Errorf("聊天室編號格式不對：應是數字（群組與頻道為負數）或 @頻道名稱")
	}
	if m.Vault == nil {
		return 0, fmt.Errorf("缺少加密金鑰，無法保存權杖")
	}
	bot, err := m.GetMe(ctx, token)
	if err != nil {
		return 0, err
	}
	var info struct {
		ID        int64  `json:"id"`
		Title     string `json:"title"`
		Username  string `json:"username"`
		FirstName string `json:"first_name"`
		LastName  string `json:"last_name"`
	}
	if err := m.telegram(ctx, token, "getChat", map[string]any{"chat_id": chat}, &info); err != nil {
		return 0, err
	}
	if info.ID != 0 {
		chat = strconv.FormatInt(info.ID, 10)
	}
	if strings.TrimSpace(label) == "" {
		label = "Telegram・" + chatName(info.Title, info.Username, info.FirstName, info.LastName) + "（@" + bot.Username + "）"
	}
	sealed, err := m.Vault.EncryptFor(token, channelPurpose)
	if err != nil {
		return 0, err
	}
	return insertChannel(ctx, s, userID, KindTelegram, "own", cut(strings.TrimSpace(label), 120), sealed, chat, "自己的機器人 @"+bot.Username,
		fingerprint("own", strconv.FormatInt(bot.ID, 10), chat))
}

// AddDiscord keeps a Discord webhook: Discord's own address, read once to
// prove it exists, sealed.
func (m *Messenger) AddDiscord(ctx context.Context, s *store.Store, userID int64, raw, label string) (int64, error) {
	hook, err := m.CheckWebhook(raw)
	if err != nil {
		return 0, err
	}
	if m.Vault == nil {
		return 0, fmt.Errorf("缺少加密金鑰，無法保存 Webhook")
	}
	name, err := m.WebhookName(ctx, hook)
	if err != nil {
		return 0, err
	}
	if strings.TrimSpace(label) == "" {
		label = "Discord・" + name
	}
	sealed, err := m.Vault.EncryptFor(hook, channelPurpose)
	if err != nil {
		return 0, err
	}
	id := discordHook.FindStringSubmatch(mustPath(hook))[1]
	return insertChannel(ctx, s, userID, KindDiscord, "", cut(strings.TrimSpace(label), 120), sealed, "", "Webhook "+id[:min(len(id), 6)]+"…", fingerprint("discord", hook))
}

func mustPath(raw string) string {
	u, _ := url.Parse(raw)
	return u.Path
}

// ErrDuplicate is a channel the member already has.
var ErrDuplicate = errors.New("這個通知管道已經加入")

func insertChannel(ctx context.Context, s *store.Store, userID int64, kind, via, label, secret, target, hint, fp string) (int64, error) {
	var id int64
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1, $2::int)`, linkLock, int32(userID)); err != nil {
			return err
		}
		var count int
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT count(*),bool_or(fingerprint=$2) IS TRUE FROM notify_channels WHERE user_id=$1`, userID, fp).Scan(&count, &exists); err != nil {
			return err
		}
		if exists {
			return ErrDuplicate
		}
		if count >= MaxChannels {
			return fmt.Errorf("最多 %d 個 Telegram／Discord 通知管道，請先移除不用的", MaxChannels)
		}
		return tx.QueryRow(ctx, `INSERT INTO notify_channels(user_id,kind,via,label,secret,target,hint,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
			userID, kind, via, label, secret, target, hint, fp).Scan(&id)
	})
	return id, err
}

// loadChannels reads the member's enabled channels of the kinds, or only
// the one channel when only is set.
func loadChannels(ctx context.Context, s *store.Store, userID int64, kinds []string, only int64) ([]channel, error) {
	rows, err := s.DB.Query(ctx, `SELECT id,kind,via,label,secret,target FROM notify_channels WHERE user_id=$1 AND disabled_at IS NULL AND stopped_at IS NULL AND kind=ANY($2) AND ($3=0 OR id=$3) ORDER BY id`,
		userID, kinds, only)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (channel, error) {
		var c channel
		err := row.Scan(&c.ID, &c.Kind, &c.Via, &c.Label, &c.Secret, &c.Target)
		return c, err
	})
}

// captionMax is what a Telegram file can say under it; a longer text goes
// ahead as its own message.
const captionMax = 1024

// send writes t to one channel, with file when there is one, retrying once
// when told to wait a minute or less, and records how it went on the channel.
// A file that is refused does not keep the text back.
func (m *Messenger) send(ctx context.Context, s *store.Store, c channel, t Text, file *Attachment) DeviceResult {
	result := DeviceResult{Channel: c.ID, Kind: c.Kind, Label: c.Label}
	post := func(token string, t Text) error {
		if c.Kind == KindDiscord {
			return m.discord(ctx, http.MethodPost, token, DiscordMessage(t), nil)
		}
		return m.telegram(ctx, token, "sendMessage", map[string]any{"chat_id": c.Target, "text": TelegramText(t), "parse_mode": "HTML",
			"link_preview_options": map[string]any{"is_disabled": true}}, nil)
	}
	told := false // the text is there already
	write := func(token string) error {
		if file == nil {
			return post(token, t)
		}
		var err error
		if c.Kind == KindDiscord {
			err = m.discordFile(ctx, token, DiscordMessage(t), *file)
		} else {
			fields := map[string]string{"chat_id": c.Target}
			if text := TelegramText(t); utf8.RuneCountInString(text) <= captionMax {
				fields["caption"], fields["parse_mode"] = text, "HTML"
			} else if !told {
				if err = post(token, t); err != nil {
					return err
				}
				told = true
			}
			err = m.telegramFile(ctx, token, fields, *file)
		}
		var refused *SendError
		if err == nil {
			result.File, result.FileError = true, ""
			return nil
		}
		if errors.As(err, &refused) && (refused.RetryAfter > 0 || channelGone(c, refused)) {
			return err // the text would be refused as well
		}
		result.FileError = err.Error()
		if told {
			return nil
		}
		without := t
		without.Note = "Excel 檔案沒有附上，請到網站下載。"
		return post(token, without)
	}
	attempt := func() error {
		switch c.Kind {
		case KindTelegram:
			token := ""
			if c.Via == "site" {
				t, _, _, ok, err := m.siteBot(ctx, s.DB, false)
				if err != nil {
					return err
				}
				if !ok {
					return &SendError{Message: "網站的 Telegram 機器人尚未設定"}
				}
				token = t
			} else {
				raw, err := m.decrypt(c.Secret)
				if err != nil {
					return err
				}
				token = raw
			}
			return write(token)
		case KindDiscord:
			hook, err := m.decrypt(c.Secret)
			if err != nil {
				return err
			}
			return write(hook)
		}
		return fmt.Errorf("不支援的通知管道")
	}
	err := attempt()
	var refused *SendError
	if errors.As(err, &refused) && refused.RetryAfter > 0 && refused.RetryAfter <= time.Minute {
		select {
		case <-ctx.Done():
		case <-time.After(refused.RetryAfter):
			err = attempt()
		}
	}
	gone := false
	if errors.As(err, &refused) {
		result.Status = refused.Status
		gone = channelGone(c, refused)
	}
	var dbErr error
	if err == nil {
		result.OK = true
		_, dbErr = s.DB.Exec(ctx, `UPDATE notify_channels SET last_success_at=now(),failures=0,last_error='' WHERE id=$1`, c.ID)
	} else {
		result.Error = err.Error()
		if gone {
			_, dbErr = s.DB.Exec(ctx, `UPDATE notify_channels SET disabled_at=now(),last_error=$2 WHERE id=$1`, c.ID, result.Error)
		} else {
			_, dbErr = s.DB.Exec(ctx, `UPDATE notify_channels SET failures=failures+1,last_error=$2,disabled_at=CASE WHEN failures+1>=$3 THEN now() ELSE disabled_at END WHERE id=$1`, c.ID, result.Error, MaxFailures)
		}
	}
	if dbErr != nil && result.Error == "" {
		result.Error = dbErr.Error()
	}
	return result
}

// channelGone: the chat or webhook takes no more messages.
func channelGone(c channel, refused *SendError) bool {
	return refused.Gone || c.Kind == KindTelegram && (refused.Status == 403 || strings.Contains(refused.Message, "找不到聊天室") || c.Via == "own" && refused.Status == 401)
}

func (m *Messenger) decrypt(sealed string) (string, error) {
	if m.Vault == nil {
		return "", fmt.Errorf("缺少加密金鑰")
	}
	raw, err := m.Vault.DecryptFor(sealed, channelPurpose)
	if err != nil {
		return "", fmt.Errorf("無法解開這個通知管道的設定，請移除後重新加入")
	}
	return string(raw), nil
}
