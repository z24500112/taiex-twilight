package research

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"twstock/internal/pinetext"
)

// The 腳本文字 condition of a 快速選股 (user, 2026-12-26): what a member's Pine
// script writes on the day's candle, looked through for phrases, beside any
// other condition. The script itself is kept once, by its hash
// (pine_text_scripts); internal/pinenotify calculates it.

// PineText is the Op of such a condition.
const PineText = "pine_text"

const (
	// maxTextScripts is how many scripts one screening may read: each is
	// calculated on every stock the other conditions leave open.
	maxTextScripts = 3
	// TextBars is how many daily bars a script is calculated on, as a
	// notification's default: the same script then shares its results.
	TextBars = 500
)

// TextRule is which script, and what to look for in its texts.
type TextRule struct {
	Script  string   `json:"script"` // sha256 of its source
	Name    string   `json:"name"`
	Match   string   `json:"match"`
	Phrases []string `json:"phrases"`
}

var scriptHash = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Validate also trims the phrases.
func (t *TextRule) Validate() error {
	if t == nil || t.Script == "" {
		return fmt.Errorf("請選擇腳本文字條件的 Pine 腳本")
	}
	if !scriptHash.MatchString(t.Script) {
		return fmt.Errorf("腳本文字條件的腳本編號不正確")
	}
	if t.Name = strings.TrimSpace(t.Name); utf8.RuneCountInString(t.Name) > 128 {
		return fmt.Errorf("腳本名稱最多 128 個字")
	}
	phrases, err := pinetext.Clean(t.Phrases)
	if err != nil {
		return err
	}
	t.Phrases = phrases
	switch t.Match {
	case pinetext.Any, pinetext.All, pinetext.None:
		if len(phrases) == 0 {
			return fmt.Errorf("請至少選擇一個要找的文字，或改成「有任何文字」")
		}
	case pinetext.Drawn:
		t.Phrases = []string{}
	default:
		return fmt.Errorf("腳本文字的比對方式不正確")
	}
	return nil
}

// TextScripts are the scripts the condition reads, each once.
func (d ScreenDefinition) TextScripts() []TextRule {
	scripts, seen := []TextRule{}, map[string]bool{}
	var walk func(Condition)
	walk = func(c Condition) {
		if c.Op == PineText && c.Text != nil && !seen[c.Text.Script] {
			seen[c.Text.Script] = true
			scripts = append(scripts, *c.Text)
		}
		for _, child := range c.Children {
			walk(child)
		}
	}
	walk(d.Condition)
	return scripts
}

func (d ScreenDefinition) validateTexts() error {
	scripts := d.TextScripts()
	if len(scripts) == 0 {
		return nil
	}
	if len(scripts) > maxTextScripts {
		return fmt.Errorf("一次選股最多使用 %d 份不同的腳本", maxTextScripts)
	}
	if d.HasIntraday() {
		return fmt.Errorf("腳本文字條件看的是收盤後的日 K，不能和盤中價條件一起使用")
	}
	return nil
}

// ScriptText is what a script wrote on a stock's candle of a day.
type ScriptText struct {
	// Status is ok, stale (the script's last bar is an earlier day's) or error.
	Status string          `json:"status"`
	Texts  []pinetext.Text `json:"texts"`
	// Missing are the minute timeframes the script asked for in vain.
	Missing []string  `json:"missing_minutes,omitempty"`
	Error   string    `json:"error,omitempty"`
	At      time.Time `json:"at"`
}

// judge is a condition's explanation from what its script wrote; nil while
// that is not calculated.
func (t *TextRule) judge(text *ScriptText) Explanation {
	x := Explanation{Op: PineText}
	switch {
	case t == nil:
		x.Reason = "腳本文字條件不完整"
	case text == nil:
		x.Reason = notCalculated
	case text.Status == "stale":
		x.Reason = "腳本的最後一根 K 棒不是這一天，可能停牌或沒有成交"
	case text.Status != "ok":
		x.Reason = "腳本無法計算：" + text.Error
	default:
		lines := pinetext.Lines(text.Texts)
		result, found := pinetext.Judge(lines, t.Match, t.Phrases)
		x.Result, x.Lines, x.Found = truth(result), lines, found
	}
	return x
}

// notCalculated is why a script's condition says nothing where the other
// conditions decided the stock already.
const notCalculated = "其他條件已經決定結果，沒有計算腳本"

// lacks are the scripts whose texts of the stock are not calculated.
func (in Input) lacks(scripts []TextRule) []string {
	waits := []string{}
	for _, s := range scripts {
		if in.Texts[s.Script] == nil {
			waits = append(waits, s.Script)
		}
	}
	return waits
}

// TextResult is what one script wrote on a stock, as a result keeps it: every
// line, and those phrases of the conditions that are in them.
type TextResult struct {
	Script  string    `json:"script"`
	Name    string    `json:"name"`
	Status  string    `json:"status"`
	Lines   []string  `json:"lines"`
	Found   []string  `json:"found"`
	Missing []string  `json:"missing_minutes,omitempty"`
	Error   string    `json:"error,omitempty"`
	At      time.Time `json:"at"`
}

func (in Input) textResults(root Condition, scripts []TextRule) []TextResult {
	out := []TextResult{}
	for _, s := range scripts {
		text := in.Texts[s.Script]
		if text == nil {
			continue
		}
		r := TextResult{Script: s.Script, Name: s.Name, Status: text.Status, Lines: pinetext.Lines(text.Texts), Found: []string{},
			Missing: text.Missing, Error: text.Error, At: text.At}
		phrases := []string{}
		var walk func(Condition)
		walk = func(c Condition) {
			if c.Op == PineText && c.Text != nil && c.Text.Script == s.Script {
				phrases = append(phrases, c.Text.Phrases...)
			}
			for _, child := range c.Children {
				walk(child)
			}
		}
		walk(root)
		seen := map[string]bool{}
		for _, phrase := range pinetext.Found(r.Lines, phrases) {
			if !seen[phrase] {
				seen[phrase] = true
				r.Found = append(r.Found, phrase)
			}
		}
		out = append(out, r)
	}
	return out
}
