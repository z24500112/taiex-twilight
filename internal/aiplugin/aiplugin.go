// Package aiplugin makes the plugin a member installs in their AI instead of
// the bare connection (user, 2026-12-29): the address of /mcp, and manuals
// that say how a whole task is done with the site's tools.
//
// The manuals are the same for every AI; each service wants files of its own
// around them. Nothing of a member is in a plugin: they still sign in and
// agree on the site before it can do anything.
package aiplugin

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"strings"
	"time"
)

const (
	// Name is the plugin's, its marketplace's and its server's: the AIs take
	// small letters and hyphens only.
	Name = "mupan"
	// Title is what a member sees.
	Title = "暮盤"
	// Version goes up with every change of what is in a plugin; an installed one
	// is not renewed otherwise. TestPinned holds both together.
	Version = "1.1.0"
	// Updated is the day of this version.
	Updated = "2026-12-29"
)

const (
	Claude      = "claude"
	ChatGPT     = "chatgpt"
	Antigravity = "antigravity"
)

// Kinds are the AIs there is a plugin for.
var Kinds = []string{Claude, ChatGPT, Antigravity}

const (
	about  = "台股盤後研究網站「暮盤」：用說的查股票、挑股票、跑回測、優化策略，附一套操作手冊。"
	detail = "接上你自己的暮盤帳號後，AI 可以查行情、籌碼、公司與估值，建立選股範本、策略與 Pine 腳本，執行選股與回測，並整理盤後重點、優化策略。要先有暮盤的會員帳號，安裝後登入並勾選權限才能使用。內容是研究資料，不是投資建議。"
)

// Manual is one of the manuals, as the page lists them.
type Manual struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Text string `json:"text"`
	// Try is what a member can say.
	Try string `json:"try"`
}

var Manuals = []Manual{
	{"strategy-tuning", "策略優化", "看懂一份回測哪裡賠錢，一次改一個地方，再用沒看過的時間驗證，比較新舊成績。", "幫我優化這個策略，讓回測報酬率更高"},
	{"screen-tuning", "選股條件優化", "看範本每天選出幾檔、哪一條太嚴或太鬆，改完再用回測比較新舊條件，選到之後有沒有比較會漲。", "幫我優化選股範本的條件，讓它選得更準"},
	{"pick-stocks", "幫我挑股票", "你沒有想好條件時，從趨勢、籌碼、基本面三個角度選股再交叉比對，寫清楚理由與風險。", "從趨勢、籌碼、基本面幫我挑幾檔值得研究的股票"},
	{"stock-checkup", "個股健檢", "整理一檔股票的走勢、法人、主力、大戶、融資、估值與處置風險，最後列出要注意的地方。", "幫我健檢 2330"},
	{"daily-review", "盤後重點", "整理大盤、資金流向、處置股、隔日當沖、新聞，以及你的自選股有什麼變化。", "今天盤後重點"},
	{"screen-and-backtest", "用說的選股與回測", "把一句話變成選股條件，執行、看結果、存成範本，再接著做策略與回測。", "找外資連買 3 天又站上月線的股票"},
	{"pine-and-alerts", "Pine 腳本與通知", "寫 Pine 腳本、先試算幾檔，再設定收盤後通知、盤中通知或個股提醒。", "幫我寫一個均線黃金交叉的指標，出現就通知我"},
}

//go:embed manuals assets/icon.png
var manuals embed.FS

type file struct {
	name string
	body []byte
}

// skill is a manual with what holds for all of them behind it.
func skill(id string) ([]byte, error) {
	own, err := manuals.ReadFile("manuals/" + id + "/SKILL.md")
	if err != nil {
		return nil, err
	}
	common, err := manuals.ReadFile("manuals/common.md")
	if err != nil {
		return nil, err
	}
	return bytes.Join([][]byte{own, common}, []byte("\n")), nil
}

type object = map[string]any

func text(v any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.SetIndent("", "  ")
	if err := e.Encode(v); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func tries(n int) []string {
	out := []string{}
	for _, m := range Manuals[:n] {
		out = append(out, m.Try)
	}
	return out
}

// around are the files a service wants besides the manuals. The icon is the
// site's own (web/public/favicon.svg).
func around(kind, origin string) ([]file, error) {
	address, author := origin+"/mcp", object{"name": Title, "url": origin}
	readme, err := manuals.ReadFile("manuals/README.md")
	if err != nil {
		return nil, err
	}
	icon, err := manuals.ReadFile("assets/icon.png")
	if err != nil {
		return nil, err
	}
	switch kind {
	case Claude:
		// code.claude.com/docs/en/plugins/manifest-reference
		return []file{
			{".claude-plugin/plugin.json", text(object{"name": Name, "displayName": Title, "version": Version, "description": about, "author": author, "homepage": origin})},
			{".mcp.json", text(object{"mcpServers": object{Name: object{"type": "http", "url": address}}})},
			{"README.md", readme},
			{".claude-plugin/icon.png", icon},
		}, nil
	case ChatGPT:
		// developers.openai.com/plugins/build/plugins. It introduces itself by a
		// description of its own (chatgpt.com/oauth/client.json).
		face := object{"displayName": Title, "shortDescription": "台股盤後研究、選股與回測", "longDescription": detail, "developerName": Title, "category": "Finance", "websiteURL": origin, "defaultPrompt": tries(3), "logo": "./assets/icon.png", "composerIcon": "./assets/icon.png"}
		return []file{
			{"plugin.json", text(object{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": Name, "version": Version, "description": about, "author": author, "homepage": origin,
				"extensions": object{"com.openai": object{"interface": face}}})},
			{"mcp.json", text(object{"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": object{Name: object{"type": "streamable-http", "url": address,
				"extensions": object{"com.openai": object{"auth": object{"type": "oauth", "authorizationUrl": origin + "/oauth/authorize", "tokenUrl": origin + "/oauth/token", "client": object{"mode": "cimd"}}}}}}})},
			{"README.md", readme},
			{"assets/icon.png", icon},
		}, nil
	case Antigravity:
		// antigravity.google/docs/build-plugins; it finds out by itself how to
		// sign in (docs/build-mcp-servers).
		return []file{
			{"plugin.json", text(object{"$schema": "https://antigravity.google/schemas/v1/plugin.json", "name": Name, "displayName": Title, "version": Version, "description": about, "author": author, "homepage": origin, "logo": "assets/icon.png", "suggestedPrompts": tries(3)})},
			{"mcp_config.json", text(object{"mcpServers": object{Name: object{"url": address}}})},
			{"README.md", readme},
			{"assets/icon.png", icon},
		}, nil
	}
	return nil, fmt.Errorf("no plugin for %q", kind)
}

// File is what a plugin is called when it is downloaded.
func File(kind string) string { return Name + "-" + kind + "-" + Version + ".zip" }

// Zip is the plugin for an AI, with the site it belongs to. The same version
// gives the same bytes: the marketplace names their hash.
func Zip(kind, origin string) ([]byte, error) {
	files, err := around(kind, origin)
	if err != nil {
		return nil, err
	}
	for _, m := range Manuals {
		body, err := skill(m.ID)
		if err != nil {
			return nil, err
		}
		files = append(files, file{"skills/" + m.ID + "/SKILL.md", body})
	}
	day, err := time.Parse(time.DateOnly, Updated)
	if err != nil {
		return nil, err
	}
	folder := ""
	if kind == Antigravity {
		// It is installed from the folder a member unpacks.
		folder = Name
	}
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, f := range files {
		w, err := z.CreateHeader(&zip.FileHeader{Name: path.Join(folder, f.name), Method: zip.Deflate, Modified: day})
		if err == nil {
			_, err = w.Write(f.body)
		}
		if err != nil {
			return nil, err
		}
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// Marketplace is the list Claude Code installs from
// (code.claude.com/docs/en/plugins/marketplace-reference).
func Marketplace(origin string) ([]byte, error) {
	body, err := Zip(Claude, origin)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(body)
	return text(object{"name": Name, "owner": object{"name": Title, "url": origin}, "description": about, "plugins": []object{{"name": Name, "displayName": Title, "description": about,
		"source": object{"source": "archive", "url": origin + "/plugins/" + File(Claude), "sha256": hex.EncodeToString(sum[:])}}}}), nil
}

// Kind is the AI a downloaded file is for, "" where there is none of this name.
func Kind(name string) string {
	for _, kind := range Kinds {
		if name == File(kind) || name == strings.Replace(File(kind), "-"+Version, "", 1) {
			return kind
		}
	}
	return ""
}
