package httpapi

import (
	"slices"
	"strings"

	"twstock/internal/aiauth"
	"twstock/internal/aiplugin"
)

// The manuals, read as they are now by an AI with the plugin and by one
// without (user, 2026-12-29).
var aiManualTools = []aiTool{{Name: "read_manual", Title: "讀操作手冊", Compact: true, Scope: aiauth.ScopeRead,
	Text:   "暮盤給 AI 的操作手冊：一件事該用哪些工具、照什麼順序做、怎麼判讀、用什麼格式回答。會員要優化策略、優化選股條件、挑股票、健檢股票、看盤後重點、用說的選股或回測、寫 Pine 腳本或設定通知時，動手前先讀對應的那一份並照著做。不填 name 會列出全部手冊與使用時機。",
	Params: []aiParam{{Name: "name", Type: "string", Text: "手冊代號，例如 strategy-tuning；不填列出全部"}}, Run: aiReadManual}}

func aiReadManual(c *aiCall) (any, error) {
	asked := c.text("name")
	i := slices.IndexFunc(aiplugin.Manuals, func(m aiplugin.Manual) bool { return m.ID == asked || m.Name == asked })
	if i < 0 {
		rows := []any{}
		for _, m := range aiplugin.Manuals {
			when, _, err := aiplugin.Read(m.ID)
			if err != nil {
				return nil, err
			}
			rows = append(rows, map[string]any{"代號": m.ID, "名稱": m.Name, "使用時機": when, "會員可以說": m.Try})
		}
		c.detail = "全部手冊"
		out := map[string]any{"手冊": rows, "下一步": "用 read_manual 加上 name 讀適合的那一份，再照著做"}
		if asked != "" && asked != aiplugin.Guide {
			out["說明"] = "沒有「" + asked + "」這份手冊，請從清單挑一份"
		}
		return out, nil
	}
	m := aiplugin.Manuals[i]
	c.detail = m.Name
	_, body, err := aiplugin.Read(m.ID)
	if err != nil {
		return nil, err
	}
	return strings.TrimSpace(body), nil
}
