// Package notify runs the 通知設定 rules: during the session each enabled
// rule's 快速選股 condition is judged on its scope with today's provisional
// daily bar from the live quotes (research.LiveDailyAlgorithm), and the
// stocks that newly match are pushed to the member's browsers as one Web
// Push notification, which Windows shows as a toast (user, 2026-12-19).
package notify

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"twstock/internal/research"
)

const (
	// MaxRules is how many rules a member may keep, MaxEnabled how many may
	// scan: each one judges its whole scope at every scan.
	MaxRules   = 20
	MaxEnabled = 5
	// SessionOpen and SessionClose bound a rule's window, minutes from
	// midnight, Taipei: the regular session, its closing call included.
	SessionOpen  = 9 * 60
	SessionClose = 13*60 + 30
	// ListSize is how many stocks {名單} names.
	ListSize = 5
	// DefaultTitle and DefaultBody are a new rule's message.
	DefaultTitle = "{規則名稱}"
	DefaultBody  = "{時間} 新符合 {檔數} 檔：{名單}"
)

// Intervals are the minutes a rule may wait between scans.
var Intervals = []int{1, 3, 5, 10, 15}

// Placeholders are what a message template may say, in the editor's order.
var Placeholders = []string{"規則名稱", "檔數", "時間", "名單", "第一檔", "第一檔價格", "第一檔漲跌幅"}

// Rule is a member's notification rule.
type Rule struct {
	ID         int64                     `json:"id"`
	UserID     int64                     `json:"-"`
	Name       string                    `json:"name"`
	Enabled    bool                      `json:"enabled"`
	Definition research.ScreenDefinition `json:"definition"`
	Interval   int                       `json:"interval_minutes"`
	Start      string                    `json:"start_time"`
	End        string                    `json:"end_time"`
	Title      string                    `json:"title_template"`
	Body       string                    `json:"body_template"`
	// Channels are the kinds it sends to (KindBrowser, KindTelegram, KindDiscord).
	Channels []string `json:"channels"`
}

// clock reads HH:MM as minutes from midnight.
func clock(s string) (int, bool) {
	t, err := time.Parse("15:04", s)
	if err != nil || t.Format("15:04") != s {
		return 0, false
	}
	return t.Hour()*60 + t.Minute(), true
}

var placeholder = regexp.MustCompile(`\{([^{}]*)\}`)

func checkTemplate(label, tpl string, limit int) error {
	n := utf8.RuneCountInString(strings.TrimSpace(tpl))
	if n == 0 || n > limit {
		return fmt.Errorf("%s須為 1～%d 個字", label, limit)
	}
	for _, m := range placeholder.FindAllStringSubmatch(tpl, -1) {
		if !slices.Contains(Placeholders, m[1]) {
			return fmt.Errorf("%s的「{%s}」不是可用的代入欄位", label, m[1])
		}
	}
	return nil
}

// Validate checks a rule as the page saves it.
func (r Rule) Validate() error {
	if n := utf8.RuneCountInString(strings.TrimSpace(r.Name)); n == 0 || n > 64 {
		return fmt.Errorf("名稱須為 1～64 個字")
	}
	if err := r.Definition.ValidateLive(); err != nil {
		return err
	}
	if _, err := NormalizeKinds(r.Channels); err != nil {
		return err
	}
	if !slices.Contains(Intervals, r.Interval) {
		return fmt.Errorf("掃描頻率須為 1、3、5、10 或 15 分鐘")
	}
	start, ok1 := clock(r.Start)
	end, ok2 := clock(r.End)
	if !ok1 || !ok2 || start < SessionOpen || end > SessionClose || start > end {
		return fmt.Errorf("時段須在 09:00～13:30 之間，開始不晚於結束")
	}
	if err := checkTemplate("通知標題", r.Title, 80); err != nil {
		return err
	}
	return checkTemplate("通知內容", r.Body, 300)
}

// Due reports whether r scans at minute m (from midnight, Taipei): within
// its window, every Interval minutes from its start.
func (r Rule) Due(m int) bool {
	start, ok1 := clock(r.Start)
	end, ok2 := clock(r.End)
	if !ok1 || !ok2 || r.Interval <= 0 {
		return false
	}
	return m >= start && m <= end && (m-start)%r.Interval == 0
}

// Hit is a stock a scan newly matched.
type Hit struct {
	Symbol     string           `json:"symbol"`
	Name       string           `json:"name"`
	Close      *float64         `json:"close,omitempty"`
	ChangeRate *float64         `json:"change_rate,omitempty"`
	Sort       *float64         `json:"-"`
	Operands   []map[string]any `json:"operands,omitempty"`
}

// Message is what a push says: the rule, the quote time and the stocks, in
// the rule's order.
type Message struct {
	Rule string
	Time time.Time
	Hits []Hit
}

func price(v float64) string {
	return strconv.FormatFloat(v, 'f', -1, 64)
}

// Render fills a template's placeholders from m.
func Render(tpl string, m Message) string {
	values := map[string]string{
		"規則名稱": m.Rule,
		"檔數":   strconv.Itoa(len(m.Hits)),
		"時間":   m.Time.Format("15:04"),
	}
	names := []string{}
	for i, h := range m.Hits {
		if i == ListSize {
			names[len(names)-1] += "…"
			break
		}
		names = append(names, strings.TrimSpace(h.Symbol+" "+h.Name))
	}
	values["名單"] = strings.Join(names, "、")
	if len(m.Hits) > 0 {
		first := m.Hits[0]
		values["第一檔"] = strings.TrimSpace(first.Symbol + " " + first.Name)
		if first.Close != nil {
			values["第一檔價格"] = price(*first.Close)
		}
		if first.ChangeRate != nil {
			values["第一檔漲跌幅"] = fmt.Sprintf("%+.2f%%", *first.ChangeRate*100)
		}
	}
	return placeholder.ReplaceAllStringFunc(tpl, func(s string) string {
		if v, ok := values[s[1:len(s)-1]]; ok {
			return v
		}
		return s
	})
}
