package notify

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestNormalizeKinds(t *testing.T) {
	got, err := NormalizeKinds([]string{"discord", "browser", "discord"})
	if err != nil || strings.Join(got, ",") != "browser,discord" {
		t.Fatal(got, err)
	}
	if _, err := NormalizeKinds(nil); err == nil {
		t.Fatal("no channel taken")
	}
	if _, err := NormalizeKinds([]string{"line"}); err == nil {
		t.Fatal("unknown kind taken")
	}
}

func TestCheckWebhook(t *testing.T) {
	m := &Messenger{}
	token := strings.Repeat("Ab3_-", 13)
	for _, ok := range []string{
		"https://discord.com/api/webhooks/123456789012345678/" + token,
		" https://discordapp.com/api/webhooks/123456789012345678/" + token + " ",
		"https://ptb.discord.com/api/v10/webhooks/123456789012345678/" + token,
		"https://discord.com/api/webhooks/123456789012345678/" + token + "?thread_id=987654321098765432",
	} {
		if _, err := m.CheckWebhook(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	// The server fetches the address: only Discord's own hosts, over https.
	for _, bad := range []string{
		"http://discord.com/api/webhooks/123456789012345678/" + token,
		"https://discord.com.evil.example/api/webhooks/123456789012345678/" + token,
		"https://127.0.0.1/api/webhooks/123456789012345678/" + token,
		"https://user@discord.com/api/webhooks/123456789012345678/" + token,
		"https://discord.com/api/webhooks/123456789012345678/" + token + "/extra",
		"https://discord.com/api/webhooks/123/" + token,
		"https://discord.com/api/webhooks/123456789012345678/" + token + "?wait=false",
		"https://discord.com/api/webhooks/123456789012345678/" + token + "#x",
		"discord.com/api/webhooks/123456789012345678/" + token,
	} {
		if _, err := m.CheckWebhook(bad); err == nil {
			t.Errorf("%s taken", bad)
		}
	}
	// Tests point the messenger at a stand-in: only that one is taken then.
	local := &Messenger{DiscordAPI: "http://127.0.0.1:9999"}
	if _, err := local.CheckWebhook("http://127.0.0.1:9999/api/webhooks/123456789012345678/" + token); err != nil {
		t.Fatal(err)
	}
	if _, err := local.CheckWebhook("https://discord.com/api/webhooks/123456789012345678/" + token); err == nil {
		t.Fatal("the real host taken while pointed at a stand-in")
	}
}

func TestCheckBotToken(t *testing.T) {
	if err := CheckBotToken("123456789:" + strings.Repeat("A", 35)); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "123:abc", "123456789:" + strings.Repeat("A", 35) + "/getMe", "../123456789:" + strings.Repeat("A", 35)} {
		if CheckBotToken(bad) == nil {
			t.Errorf("%q taken", bad)
		}
	}
}

func hits(n int) []Hit {
	out := []Hit{}
	for i := 0; i < n; i++ {
		close, change := 1085.5+float64(i), 0.0236
		out = append(out, Hit{Symbol: "23" + string(rune('0'+i%10)) + string(rune('0'+i/10%10)), Name: "台積<電>&", Close: &close, ChangeRate: &change})
	}
	return out
}

func TestTextOf(t *testing.T) {
	d := Delivery{ID: 42, Title: "布林<上軌>", Body: "10:12 新符合 35 檔", Hits: hits(35), DataAt: time.Date(2026, 12, 21, 2, 12, 0, 0, time.UTC)}
	text := TextOf(d, "https://stock.example/")
	if len(text.Lines) != ListMax || text.More != 5 || text.Link != "https://stock.example/?notify_delivery=42" {
		t.Fatalf("%d %d %q", len(text.Lines), text.More, text.Link)
	}
	if text.Lines[0] != "2300 台積<電>&　1,085.5　+2.36%" {
		t.Fatal(text.Lines[0])
	}
	// A link a phone cannot open is left out.
	for _, origin := range []string{"", "http://localhost:8080", "http://127.0.0.1:8080", "ftp://x"} {
		if link := TextOf(d, origin).Link; link != "" {
			t.Errorf("%s: %s", origin, link)
		}
	}
	tg := TelegramText(text)
	for _, want := range []string{"<b>布林&lt;上軌&gt;</b>", "新符合 35 檔：", "台積&lt;電&gt;&amp;", "另有 5 檔", `<a href="https://stock.example/?notify_delivery=42">`} {
		if !strings.Contains(tg, want) {
			t.Errorf("Telegram text lacks %q:\n%s", want, tg)
		}
	}
	msg := DiscordMessage(text)
	embed := msg["embeds"].([]any)[0].(map[string]any)
	if embed["title"] != "布林<上軌>" || embed["url"] != text.Link || embed["timestamp"] != "2026-12-21T02:12:00Z" ||
		!strings.Contains(embed["description"].(string), "**新符合 35 檔**") || !strings.Contains(embed["description"].(string), "另有 5 檔") {
		t.Fatal(embed)
	}
	if parse := msg["allowed_mentions"].(map[string]any)["parse"].([]string); len(parse) != 0 {
		t.Fatal("a message may mention someone")
	}
}

func TestMessagesStayWithinLimits(t *testing.T) {
	long := strings.Repeat("長", 300)
	many := []Hit{}
	for i := 0; i < ListMax; i++ {
		close := 1.0
		many = append(many, Hit{Symbol: strings.Repeat("9", 6), Name: long, Close: &close})
	}
	text := TextOf(Delivery{ID: 1, Title: long, Body: strings.Repeat("內", 2000), Hits: many}, "https://stock.example")
	tg := TelegramText(text)
	if n := utf8.RuneCountInString(tg); n > 4096 || !strings.Contains(tg, "另有") {
		t.Fatalf("Telegram %d characters", n)
	}
	d := DiscordMessage(text)["embeds"].([]any)[0].(map[string]any)
	if n := utf8.RuneCountInString(d["description"].(string)); n > 4096 || utf8.RuneCountInString(d["title"].(string)) > 256 {
		t.Fatalf("Discord description %d characters", n)
	}
}

func TestQuietErrorsKeepTokensOut(t *testing.T) {
	token := "123456789:" + strings.Repeat("S", 35)
	m := &Messenger{TelegramAPI: "http://127.0.0.1:1", Client: &http.Client{Timeout: 2 * time.Second}}
	_, err := m.GetMe(context.Background(), token)
	if err == nil || strings.Contains(err.Error(), token) || strings.Contains(err.Error(), "SSSS") {
		t.Fatalf("%v", err)
	}
	hook := "http://127.0.0.1:1/api/webhooks/123456789012345678/" + strings.Repeat("T", 68)
	d := &Messenger{DiscordAPI: "http://127.0.0.1:1", Client: &http.Client{Timeout: 2 * time.Second}}
	if _, err := d.WebhookName(context.Background(), hook); err == nil || strings.Contains(err.Error(), "TTTT") {
		t.Fatalf("%v", err)
	}
}

func TestGrouped(t *testing.T) {
	for v, want := range map[float64]string{0: "0", 999: "999", 1085: "1,085", 1234567.25: "1,234,567.25", -1500.5: "-1,500.5"} {
		if got := grouped(v); got != want {
			t.Errorf("%v: %s", v, got)
		}
	}
}

func TestTaskMessages(t *testing.T) {
	d := Delivery{ID: 7, Title: "策略回測完成：波段", Body: "總報酬 +35.20%", Task: &TaskRef{Kind: "backtest", Run: 3}}
	text := TextOf(d, "https://example.com")
	if got := TelegramText(text); !strings.Contains(got, `<a href="https://example.com/?notify_delivery=7">在網站查看結果</a>`) || strings.Contains(got, "名單") {
		t.Fatal(got)
	}
	embed := DiscordMessage(text)["embeds"].([]any)[0].(map[string]any)
	if embed["footer"].(map[string]any)["text"] != "暮盤・任務通知" {
		t.Fatal(embed)
	}
	for seconds, want := range map[float64]string{0.2: "1 秒", 59.4: "59 秒", 60: "1 分", 200: "3 分 20 秒", 3600: "1 小時", 23256: "6 小時 28 分"} {
		if got := Took(seconds); got != want {
			t.Fatal(seconds, got)
		}
	}
}
