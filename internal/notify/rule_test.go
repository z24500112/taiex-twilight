package notify

import (
	"strings"
	"testing"
	"time"

	"twstock/internal/realtime"
	"twstock/internal/research"
)

func testRule() Rule {
	return Rule{Name: "布林上軌突破", Interval: 5, Start: "09:00", End: "13:30", Title: DefaultTitle, Body: DefaultBody, Channels: []string{KindBrowser},
		Definition: research.ScreenDefinition{Markets: []string{"twse", "tpex"}, Symbols: []string{},
			Condition: research.Condition{Op: "cross_up", Left: research.Operand{Field: "close"}, Right: research.Operand{Field: "boll_upper"}},
			Sort:      research.Operand{Field: "change_rate"}, Descending: true}}
}

func TestRuleValidate(t *testing.T) {
	if err := testRule().Validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*Rule){
		"no name":          func(r *Rule) { r.Name = "  " },
		"interval 2":       func(r *Rule) { r.Interval = 2 },
		"before the open":  func(r *Rule) { r.Start = "08:59" },
		"after the close":  func(r *Rule) { r.End = "13:31" },
		"reversed":         func(r *Rule) { r.Start, r.End = "11:00", "10:00" },
		"bad clock":        func(r *Rule) { r.Start = "9:00" },
		"empty title":      func(r *Rule) { r.Title = "" },
		"long body":        func(r *Rule) { r.Body = strings.Repeat("字", 301) },
		"unknown field":    func(r *Rule) { r.Body = "{股價}" },
		"no market":        func(r *Rule) { r.Definition.Markets = nil },
		"position field":   func(r *Rule) { r.Definition.Condition.Left = research.Operand{Field: "position_return"} },
		"a Pine indicator": func(r *Rule) { r.Definition.Pine = &research.PineScreen{ScriptID: 1, Timeframe: "1D", Bars: 500} },
	} {
		r := testRule()
		change(&r)
		if r.Validate() == nil {
			t.Errorf("%s validated", name)
		}
	}
}

func TestRuleDue(t *testing.T) {
	r := testRule()
	r.Start, r.End, r.Interval = "09:30", "10:00", 15
	due := []int{}
	for m := SessionOpen; m <= SessionClose; m++ {
		if r.Due(m) {
			due = append(due, m)
		}
	}
	if len(due) != 3 || due[0] != 9*60+30 || due[1] != 9*60+45 || due[2] != 10*60 {
		t.Fatalf("due %v", due)
	}
	r.Interval = 1
	if !r.Due(9*60+31) || r.Due(9*60+29) || r.Due(10*60+1) {
		t.Fatal("every minute of the window")
	}
}

func TestRender(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	hits := []Hit{{Symbol: "2330", Name: "台積電", Close: f(1085), ChangeRate: f(.0325)}}
	for _, s := range []string{"2317", "2454", "2303", "2412", "3008"} {
		hits = append(hits, Hit{Symbol: s, Name: "股" + s})
	}
	at := time.Date(2026, 12, 21, 10, 12, 35, 0, realtime.Taipei)
	m := Message{Rule: "布林上軌突破", Time: at, Hits: hits}
	if got := Render(DefaultBody, m); got != "10:12 新符合 6 檔：2330 台積電、2317 股2317、2454 股2454、2303 股2303、2412 股2412…" {
		t.Fatal(got)
	}
	if got := Render("{規則名稱}｜{第一檔} {第一檔價格} {第一檔漲跌幅}", m); got != "布林上軌突破｜2330 台積電 1085 +3.25%" {
		t.Fatal(got)
	}
	if got := Render(DefaultBody, Message{Rule: "x", Time: at, Hits: hits[:1]}); got != "10:12 新符合 1 檔：2330 台積電" {
		t.Fatal(got)
	}
}

func TestSortHits(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	hits := []Hit{{Symbol: "3"}, {Symbol: "2", Sort: f(1)}, {Symbol: "1", Sort: f(5)}, {Symbol: "4", Sort: f(5)}}
	sortHits(hits, true)
	got := ""
	for _, h := range hits {
		got += h.Symbol
	}
	if got != "1423" {
		t.Fatal(got)
	}
	sortHits(hits, false)
	got = ""
	for _, h := range hits {
		got += h.Symbol
	}
	if got != "2143" {
		t.Fatal(got)
	}
}
