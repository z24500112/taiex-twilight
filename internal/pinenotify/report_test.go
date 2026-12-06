package pinenotify

import (
	"bytes"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/pinescreen"
)

func TestAStockIsListedWhenALineOfItsTextsContainsATickedPhrase(t *testing.T) {
	texts := []Text{{Text: "【15分動作】多方進場\n【綜合】進多｜▲首次級距 分:25.0\n 帶量主攻 \n\n帶量主攻"}, {Text: "90過熱", Tooltip: "RSV溫度提示"}}
	if got := Lines(texts); !reflect.DeepEqual(got, []string{"【15分動作】多方進場", "【綜合】進多｜▲首次級距 分:25.0", "帶量主攻", "90過熱"}) {
		t.Fatalf("%q", got)
	}
	// In the order ticked; a phrase can be a part of a line.
	if got := Match(texts, []string{"過熱", "底部翻多", "進多", "帶量主攻"}, false); !reflect.DeepEqual(got, []string{"過熱", "進多", "帶量主攻"}) {
		t.Fatalf("%q", got)
	}
	if got := Match(texts, []string{"底部翻多", ""}, false); len(got) != 0 || got == nil {
		t.Fatalf("%q", got)
	}
	// Without a choice of phrases any text lists the stock, by its lines.
	if got := Match(texts, nil, true); len(got) != 4 {
		t.Fatalf("%q", got)
	}
	if got := Match(nil, []string{"進多"}, true); len(got) != 0 {
		t.Fatalf("%q", got)
	}
	// A tooltip is not on the candle.
	if got := Match(texts, []string{"RSV"}, false); len(got) != 0 {
		t.Fatalf("%q", got)
	}
}

func TestBarDatesAndMissingMinuteCandles(t *testing.T) {
	// 2026-12-04 09:00 in Taipei is 01:00 UTC.
	if got := barDate(time.Date(2026, 12, 4, 1, 0, 0, 0, time.UTC).UnixMilli()); got != "2026-12-04" {
		t.Fatal(got)
	}
	if got := barDate(time.Date(2026, 12, 3, 17, 0, 0, 0, time.UTC).UnixMilli()); got != "2026-12-04" {
		t.Fatal(got)
	}
	requests := []pinescreen.Request{{Symbol: "TWSE:2330", Timeframe: "1", Rows: 0}, {Symbol: "TWSE:2330", Timeframe: "15", Rows: 0},
		{Symbol: "TWSE:2330", Timeframe: "5", Rows: 2400}, {Symbol: "TWSE:2330", Timeframe: "1D", Rows: 0}, {Symbol: "TWSE:2317", Timeframe: "1", Rows: 0}}
	if got := missingMinutes(requests); !reflect.DeepEqual(got, []string{"1", "15"}) {
		t.Fatalf("%q", got)
	}
	if got := missingMinutes(nil); len(got) != 0 {
		t.Fatalf("%q", got)
	}
}

func TestRulesAcceptAV6IndicatorAndAScreeningScope(t *testing.T) {
	for source, ok := range map[string]bool{
		"//@version=6\nindicator(\"x\")\nplot(close)": true,
		"// @version = 6 \r\nindicator(\"x\")":        true,
		"//@version=5\nindicator(\"x\")":              false,
		"indicator(\"x\")":                            false,
		"//@version=6\nstrategy(\"x\")":               false,
		"//@version=6\n  library(\"x\")":              false,
		"   ":                                         false,
	} {
		if err := CheckSource(source); (err == nil) != ok {
			t.Fatalf("%q: %v", source, err)
		}
	}
	if err := CheckSource("//@version=6\n" + strings.Repeat("x", 1<<20)); err == nil {
		t.Fatal("a script over 1 MB")
	}
	for name, scope := range map[string]Universe{
		"no market":         {},
		"an unknown market": {Markets: []string{"nyse"}},
		"groups unwatched":  {Markets: []string{"twse"}, WatchGroupIDs: []int64{1}},
		"no group":          {Markets: []string{"twse"}, WatchOnly: true, WatchGroupIDs: []int64{}},
		"an unknown tier":   {Markets: []string{"twse"}, CapitalTiers: []string{"huge"}},
		"a long symbol":     {Markets: []string{"twse"}, Symbols: []string{"1234567890123"}},
	} {
		if scope.Validate() == nil {
			t.Fatalf("accepted: %s", name)
		}
	}
	scope := Universe{Markets: []string{"twse", "tpex"}, Symbols: []string{"2330"}, IncludeETF: true, WatchOnly: true, WatchGroupIDs: []int64{3, 4}, CapitalTiers: []string{"large", "small"}}
	if err := scope.Validate(); err != nil {
		t.Fatal(err)
	}
	if got := scope.Scope(); got != "指定代號 1 檔；上市、上櫃；含 ETF；僅自選股（2 個群組）；股本：大型、小型" {
		t.Fatal(got)
	}
	// The scope resolves as a screening's does, with no symbols as an empty list.
	if d := (Universe{Markets: []string{"twse"}}).Definition(); d.Symbols == nil || d.Pine != nil || len(d.Markets) != 1 {
		t.Fatalf("%+v", d)
	}
	markers, err := CleanMarkers([]string{" 帶量主攻 ", "", "帶量主攻", "進多"})
	if err != nil || !reflect.DeepEqual(markers, []string{"帶量主攻", "進多"}) {
		t.Fatal(markers, err)
	}
	if _, err = CleanMarkers([]string{"兩行\n文字"}); err == nil {
		t.Fatal("a phrase of two lines")
	}
	if _, err = CleanMarkers([]string{strings.Repeat("長", 101)}); err == nil {
		t.Fatal("a phrase over 100 characters")
	}
	many := make([]string, MaxMarkers+1)
	for i := range many {
		many[i] = strings.Repeat("字", i+1)[:3] + string(rune('a'+i%26)) + strings.Repeat("x", i/26)
	}
	if _, err = CleanMarkers(many); err == nil {
		t.Fatal("too many phrases")
	}
}

func number(v float64) *float64 { return &v }

func sampleRun() (Run, []Row) {
	started, completed := time.Date(2026, 12, 4, 9, 45, 0, 0, time.UTC), time.Date(2026, 12, 4, 10, 30, 0, 0, time.UTC)
	volume := int64(21_870_000)
	run := Run{ID: 7, RuleID: 3, UserID: 1, Date: "2026-12-04", Origin: "schedule", State: "completed", Name: "墓盤 日線", Bars: 500,
		Universe: Universe{Markets: []string{"twse", "tpex"}}, Markers: []string{"帶量主攻", "爆量停利", "進多"}, SendMail: true, SendEmpty: true,
		Total: 5, Done: 5, Hits: 2, Errors: 1, Runtime: "bdfa1ad7162a1266039cde19f544f9ba", StartedAt: &started, CompletedAt: &completed}
	rows := []Row{
		{Symbol: "0050", Name: "元大台灣50", Market: "etf", Status: "ok", Texts: []Text{}, Matched: []string{}},
		{Symbol: "2317", Name: "鴻海", Market: "twse", Industry: "其他電子業", Close: number(210), Change: number(-4.5), Volume: &volume, Status: "ok",
			Texts: []Text{{Text: "爆量停利"}}, Matched: []string{"爆量停利"}, Notes: Notes{MissingMinutes: []string{"1", "15"}}},
		{Symbol: "2330", Name: "台積電", Market: "twse", Industry: "半導體業", Close: number(1200), Change: number(15), Volume: &volume, Status: "ok",
			Texts: []Text{{Text: "【綜合】進多｜▲首次級距\n帶量主攻", Tooltip: "來源K起始 12/04"}, {Text: "90過熱"}}, Matched: []string{"帶量主攻", "進多"}},
		{Symbol: "3008", Name: "大立光", Market: "twse", Status: "stale", Texts: []Text{}, Matched: []string{}},
		{Symbol: "6488", Name: "環球晶", Market: "tpex", Status: "error", Error: "第 12 行：未定義的識別字", Texts: []Text{}, Matched: []string{}},
	}
	return run, rows
}

func TestWorkbookListsTheStocksTheirTextsAndWhatToReadWithCare(t *testing.T) {
	run, rows := sampleRun()
	data, err := Workbook(run, rows)
	if err != nil {
		t.Fatal(err)
	}
	book, err := excelize.OpenReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	if got := book.GetSheetList(); !reflect.DeepEqual(got, []string{"通知清單", "全部標記", "未完成與備註", "執行資訊"}) {
		t.Fatalf("%q", got)
	}
	sheet := func(name string) [][]string {
		lines, err := book.GetRows(name)
		if err != nil {
			t.Fatal(err)
		}
		return lines
	}
	listed := sheet("通知清單")
	if !reflect.DeepEqual(listed[0], []string{"代號", "名稱", "市場", "產業", "收盤", "漲跌", "漲跌幅(%)", "成交量(張)", "符合的標記文字", "帶量主攻", "爆量停利", "進多", "K 線上的文字", "備註"}) {
		t.Fatalf("%q", listed[0])
	}
	// Only the stocks that show a ticked phrase, each phrase in a column of its own.
	if len(listed) != 3 || !reflect.DeepEqual(listed[1][:13], []string{"2317", "鴻海", "上市", "其他電子業", "210", "-4.5", "-2.1", "21870", "爆量停利", "", "✓", "", "爆量停利"}) ||
		!strings.Contains(listed[1][13], "1、15 分 K") {
		t.Fatalf("%q", listed[1])
	}
	if !reflect.DeepEqual(listed[2][:13], []string{"2330", "台積電", "上市", "半導體業", "1200", "15", "1.27", "21870", "帶量主攻、進多", "✓", "", "✓", "【綜合】進多｜▲首次級距\n帶量主攻\n\n90過熱"}) {
		t.Fatalf("%q", listed[2])
	}
	drawn := sheet("全部標記")
	if len(drawn) != 3 || !reflect.DeepEqual(drawn[2], []string{"2330", "台積電", "是", "【綜合】進多｜▲首次級距\n帶量主攻\n\n90過熱", "來源K起始 12/04"}) {
		t.Fatalf("%q", drawn)
	}
	careful := sheet("未完成與備註")
	states := []string{}
	for _, line := range careful[1:] {
		states = append(states, line[0]+" "+line[2])
	}
	if !reflect.DeepEqual(states, []string{"2317 缺分鐘 K", "3008 無當日 K 棒", "6488 執行失敗"}) || careful[3][3] != "第 12 行：未定義的識別字" {
		t.Fatalf("%q", careful)
	}
	info := map[string]string{}
	for _, line := range sheet("執行資訊")[1:] {
		if len(line) > 1 {
			info[line[0]] = line[1]
		}
	}
	for key, want := range map[string]string{"通知名稱": "墓盤 日線", "交易日": "2026-12-04", "計算根數": "500", "股票範圍": "上市、上櫃", "通知的標記文字": "帶量主攻、爆量停利、進多",
		"執行方式": "每日排程", "範圍檔數": "5", "列入通知": "2", "K 線上有文字": "2", "執行失敗": "1", "無當日 K 棒": "1", "缺分鐘 K": "1",
		"開始時間": "2026-12-04 17:45:00", "完成時間": "2026-12-04 18:30:00", "Pine 引擎版本": "bdfa1ad7162a"} {
		if info[key] != want {
			t.Fatalf("%s: %q", key, info[key])
		}
	}
	if FileName(run) != "pine-notify-20261204-3.xlsx" {
		t.Fatal(FileName(run))
	}
}

func TestWorkbookOfADayWithoutListedStocksAndOfEveryText(t *testing.T) {
	run, rows := sampleRun()
	run.NotifyAll, run.Markers, run.Sample, run.Origin = true, nil, 20, "manual"
	for i := range rows {
		rows[i].Matched = []string{}
	}
	data, err := Workbook(run, rows)
	if err != nil {
		t.Fatal(err)
	}
	book, _ := excelize.OpenReader(bytes.NewReader(data))
	defer book.Close()
	listed, _ := book.GetRows("通知清單")
	// No column per phrase when every text counts.
	if len(listed[0]) != 11 || len(listed) != 2 || listed[1][1] != "沒有符合的股票" {
		t.Fatalf("%q", listed)
	}
	info, _ := book.GetRows("執行資訊")
	text := ""
	for _, line := range info {
		text += strings.Join(line, "|") + "\n"
	}
	if !strings.Contains(text, "抽樣試跑（範圍的前 20 檔）") || !strings.Contains(text, "不篩選：K 線上有任何文字就列入") {
		t.Fatal(text)
	}
	// A text longer than a cell holds is cut, not refused.
	rows[2].Texts = []Text{{Text: strings.Repeat("長", 40000)}}
	if _, err = Workbook(run, rows); err != nil {
		t.Fatal(err)
	}
}

// The mail is an outline: how many stocks and the phrases seen most. Which
// stocks is the workbook's to say.
func TestLetterIsAnOutlineOfTheRun(t *testing.T) {
	run, rows := sampleRun()
	title, body := Letter(run, rows)
	if title != "Pine 腳本通知｜墓盤 日線｜2026-12-04：2 檔符合" {
		t.Fatal(title)
	}
	if want := "「墓盤 日線」2026-12-04 日 K 計算完成。\n\n範圍 5 檔，2 檔符合。\n出現最多的標記文字：爆量停利 1 檔、帶量主攻 1 檔、進多 1 檔。\n" +
		"另有 1 檔執行失敗、1 檔沒有當日 K 棒、1 檔缺分鐘 K。\n\n完整清單請看附件 Excel。"; body != want {
		t.Fatalf("%s", body)
	}
	// No stock is named, however many there are.
	many := []Row{}
	for i := 0; i < 45; i++ {
		row := Row{Symbol: fmt.Sprintf("%04d", 1101+i), Name: "股票", Status: "ok", Matched: []string{"進多"}}
		if i%3 == 0 {
			row.Matched = append(row.Matched, "帶量主攻")
		}
		if i == 7 {
			row.Matched = []string{"【綜合】進多｜▲首次級距 分:25.0 這一行比二十四個字還要長很多很多"}
		}
		many = append(many, row)
	}
	run.Total = 2354
	_, body = Letter(run, many)
	// A phrase that is a whole long line is named by its start.
	if want := "「墓盤 日線」2026-12-04 日 K 計算完成。\n\n範圍 2354 檔，45 檔符合。\n" +
		"出現最多的標記文字：進多 44 檔、帶量主攻 15 檔、【綜合】進多｜▲首次級距 分:25.0 這一行比… 1 檔。\n\n完整清單請看附件 Excel。"; body != want {
		t.Fatalf("%s", body)
	}
	if strings.Contains(body, "1101") || strings.Contains(body, "股票：") || len(strings.Split(body, "\n")) != 6 {
		t.Fatalf("%s", body)
	}
	// Only the five phrases seen most are named.
	varied := []Row{}
	for i, phrase := range []string{"甲", "乙", "丙", "丁", "戊", "己", "庚"} {
		for n := 0; n <= i; n++ {
			varied = append(varied, Row{Symbol: fmt.Sprintf("%d%d", i, n), Status: "ok", Matched: []string{phrase}})
		}
	}
	if _, body = Letter(run, varied); !strings.Contains(body, "出現最多的標記文字：庚 7 檔、己 6 檔、戊 5 檔、丁 4 檔、丙 3 檔。") {
		t.Fatalf("%s", body)
	}
	// A day without listed stocks has no phrases to name.
	if _, body = Letter(run, nil); body != "「墓盤 日線」2026-12-04 日 K 計算完成。\n\n範圍 2354 檔，0 檔符合。\n\n完整清單請看附件 Excel。" {
		t.Fatalf("%s", body)
	}
	// A failed run says why, in place of an outline.
	run.State, run.Error = "failed", "第 3 行：語法錯誤"
	title, body = Letter(run, nil)
	if title != "Pine 腳本通知｜墓盤 日線｜2026-12-04：執行失敗" || !strings.Contains(body, "原因：第 3 行：語法錯誤") || strings.Contains(body, "附件") {
		t.Fatal(title, body)
	}
}
