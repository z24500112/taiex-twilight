package pinenotify

import (
	"bytes"
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/xuri/excelize/v2"
)

// Target is one stock of a run's scope, as resolved when the run started.
type Target struct {
	Symbol string `json:"symbol"`
	Name   string `json:"name"`
	Market string `json:"market"`
}

// Notes are what a member should know beside a stock's texts.
type Notes struct {
	// The minute timeframes the script asked for and got no candles of.
	MissingMinutes []string `json:"missing_minutes,omitempty"`
	MS             int      `json:"ms,omitempty"`
	// Engine is "rust" for a stock the Rust engine calculated.
	Engine string `json:"engine,omitempty"`
	// SharedAt is when the texts were calculated, where an earlier calculation
	// of the same script on the same data was taken.
	SharedAt *time.Time `json:"shared_at,omitempty"`
}

// Run is one calculation of a notification for a trading day.
type Run struct {
	ID, RuleID, UserID        int64
	Date, Origin, State, Name string
	Source                    string
	Bars                      int
	Universe                  Universe
	Markers                   []string
	NotifyAll, SendMail       bool
	SendEmpty                 bool
	Sample                    int
	Symbols                   []Target
	Total, Done, Hits, Errors int
	Runtime, Error            string
	MailState                 string
	MailAttempts              int
	StartedAt, CompletedAt    *time.Time
}

// Row is one stock of a run with the day's official price beside its texts.
type Row struct {
	Symbol, Name, Market, Industry string
	Close, Change                  *float64
	Volume                         *int64
	Status                         string
	Texts                          []Text
	Matched                        []string
	Notes                          Notes
	Error                          string
}

type querier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

const runColumns = `id,rule_id,user_id,trading_date::text,origin,state,name,source,bars,universe,markers,notify_all,send_mail,send_empty,
	sample,symbols,total,done,hits,errors,runtime,error,mail_state,mail_attempts,started_at,completed_at`

// LoadRun reads a run; pgx.ErrNoRows when there is none.
func LoadRun(ctx context.Context, db querier, id int64) (Run, error) {
	var r Run
	err := db.QueryRow(ctx, `SELECT `+runColumns+` FROM pine_notify_runs WHERE id=$1`, id).Scan(&r.ID, &r.RuleID, &r.UserID, &r.Date, &r.Origin, &r.State,
		&r.Name, &r.Source, &r.Bars, &r.Universe, &r.Markers, &r.NotifyAll, &r.SendMail, &r.SendEmpty, &r.Sample, &r.Symbols, &r.Total, &r.Done, &r.Hits,
		&r.Errors, &r.Runtime, &r.Error, &r.MailState, &r.MailAttempts, &r.StartedAt, &r.CompletedAt)
	return r, err
}

// LoadRows reads a run's stocks in symbol order, each with the trading
// date's official close, change and volume.
func LoadRows(ctx context.Context, db querier, run Run) ([]Row, error) {
	rows, err := db.Query(ctx, `SELECT r.symbol,r.name,r.market,coalesce(i.industry,''),p.close::float8,p.change::float8,p.volume,
		r.status,r.labels,r.matched,r.notes,r.error
		FROM pine_notify_results r LEFT JOIN instruments i ON i.symbol=r.symbol
		LEFT JOIN prices p ON p.symbol=r.symbol AND p.date=$2::date
		WHERE r.run_id=$1 ORDER BY r.symbol`, run.ID, run.Date)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Row, error) {
		var r Row
		err := row.Scan(&r.Symbol, &r.Name, &r.Market, &r.Industry, &r.Close, &r.Change, &r.Volume, &r.Status, &r.Texts, &r.Matched, &r.Notes, &r.Error)
		return r, err
	})
}

var marketNames = map[string]string{"twse": "上市", "tpex": "上櫃", "emerging": "興櫃", "etf": "ETF"}

func marketName(market string) string {
	if name := marketNames[market]; name != "" {
		return name
	}
	return market
}

// Scope describes a notification's stocks in a line.
func (u Universe) Scope() string {
	parts := []string{}
	if len(u.Symbols) > 0 {
		parts = append(parts, fmt.Sprintf("指定代號 %d 檔", len(u.Symbols)))
	}
	markets := []string{}
	for _, market := range u.Markets {
		markets = append(markets, marketName(market))
	}
	if len(markets) > 0 {
		parts = append(parts, strings.Join(markets, "、"))
	}
	if u.IncludeETF {
		parts = append(parts, "含 ETF")
	}
	if u.WatchOnly {
		if len(u.WatchGroupIDs) > 0 {
			parts = append(parts, fmt.Sprintf("僅自選股（%d 個群組）", len(u.WatchGroupIDs)))
		} else {
			parts = append(parts, "僅自選股")
		}
	}
	if len(u.CapitalTiers) > 0 {
		names := map[string]string{"large": "大型", "medium": "中型", "mid_small": "中小型", "small": "小型"}
		tiers := []string{}
		for _, tier := range u.CapitalTiers {
			tiers = append(tiers, names[tier])
		}
		parts = append(parts, "股本："+strings.Join(tiers, "、"))
	}
	return strings.Join(parts, "；")
}

// Summary counts a run's stocks by what became of them.
type Summary struct {
	// Listed: a ticked phrase was on the last bar. Drawn: any text was.
	Listed, Drawn int
	// Stale: no bar on the trading date. Failed: the script or its data failed.
	Stale, Failed int
	// MissingMinutes: calculated without the minute candles the script asked for.
	MissingMinutes int
}

func Summarize(rows []Row) Summary {
	var s Summary
	for _, row := range rows {
		switch row.Status {
		case "stale":
			s.Stale++
		case "error":
			s.Failed++
		}
		if len(row.Matched) > 0 {
			s.Listed++
		}
		if len(row.Texts) > 0 {
			s.Drawn++
		}
		if len(row.Notes.MissingMinutes) > 0 {
			s.MissingMinutes++
		}
	}
	return s
}

func texts(row Row) string {
	parts := []string{}
	for _, text := range row.Texts {
		parts = append(parts, strings.TrimSpace(text.Text))
	}
	return strings.Join(parts, "\n\n")
}

func tooltips(row Row) string {
	parts := []string{}
	for _, text := range row.Texts {
		if tip := strings.TrimSpace(text.Tooltip); tip != "" {
			parts = append(parts, tip)
		}
	}
	return strings.Join(parts, "\n\n")
}

// A cell holds at most 32,767 characters.
func cell(text string) string {
	if utf8.RuneCountInString(text) <= 32000 {
		return text
	}
	return string([]rune(text)[:32000]) + "…"
}

func remark(row Row, date string) (state, detail string) {
	switch {
	case row.Status == "error":
		return "執行失敗", row.Error
	case row.Status == "stale":
		return "無當日 K 棒", "最後一根 K 棒不是 " + date + "，可能停牌或當日沒有成交，未比對標記文字"
	case len(row.Notes.MissingMinutes) > 0:
		return "缺分鐘 K", "腳本請求的 " + strings.Join(row.Notes.MissingMinutes, "、") + " 分 K 本站沒有資料，依賴分鐘 K 的文字不會出現"
	}
	return "", ""
}

// Workbook is the file a notification mails: the stocks that show a ticked
// phrase, every stock's texts, the stocks to read with care, and how the run
// was made.
func Workbook(run Run, rows []Row) ([]byte, error) {
	book := excelize.NewFile()
	defer book.Close()
	head, err := book.NewStyle(&excelize.Style{Font: &excelize.Font{Bold: true}, Alignment: &excelize.Alignment{Vertical: "top", WrapText: true}})
	if err != nil {
		return nil, err
	}
	wrap, err := book.NewStyle(&excelize.Style{Alignment: &excelize.Alignment{Vertical: "top", WrapText: true}})
	if err != nil {
		return nil, err
	}
	first := true
	sheet := func(name string, widths []float64, header []any, body [][]any) error {
		if first {
			first = false
			if err := book.SetSheetName("Sheet1", name); err != nil {
				return err
			}
		} else if _, err := book.NewSheet(name); err != nil {
			return err
		}
		for i, width := range widths {
			column, _ := excelize.ColumnNumberToName(i + 1)
			if err := book.SetColWidth(name, column, column, width); err != nil {
				return err
			}
		}
		if err := book.SetSheetRow(name, "A1", &header); err != nil {
			return err
		}
		last, _ := excelize.ColumnNumberToName(len(header))
		if err := book.SetCellStyle(name, "A1", last+"1", head); err != nil {
			return err
		}
		for i, line := range body {
			at := fmt.Sprintf("A%d", i+2)
			if err := book.SetSheetRow(name, at, &line); err != nil {
				return err
			}
		}
		if len(body) > 0 {
			if err := book.SetCellStyle(name, "A2", fmt.Sprintf("%s%d", last, len(body)+1), wrap); err != nil {
				return err
			}
			if err := book.AutoFilter(name, fmt.Sprintf("A1:%s%d", last, len(body)+1), nil); err != nil {
				return err
			}
		}
		return book.SetPanes(name, &excelize.Panes{Freeze: true, YSplit: 1, TopLeftCell: "A2", ActivePane: "bottomLeft"})
	}

	// A column for each ticked phrase lets the list be filtered by phrase.
	phrases := run.Markers
	if run.NotifyAll || len(phrases) > 50 {
		phrases = nil
	}
	header := []any{"代號", "名稱", "市場", "產業", "收盤", "漲跌", "漲跌幅(%)", "成交量(張)", "符合的標記文字"}
	widths := []float64{9, 16, 7, 14, 10, 9, 11, 13, 34}
	for _, phrase := range phrases {
		header, widths = append(header, phrase), append(widths, float64(min(24, max(8, utf8.RuneCountInString(phrase)*2+2))))
	}
	header, widths = append(header, "K 線上的文字", "備註"), append(widths, 44, 30)
	listed := [][]any{}
	for _, row := range rows {
		if len(row.Matched) == 0 {
			continue
		}
		line := []any{row.Symbol, row.Name, marketName(row.Market), row.Industry, nil, nil, nil, nil, strings.Join(row.Matched, "、")}
		if row.Close != nil {
			line[4] = *row.Close
			if row.Change != nil {
				line[5] = *row.Change
				if before := *row.Close - *row.Change; before > 0 {
					line[6] = float64(int64(*row.Change/before*10000+copysign(0.5, *row.Change))) / 100
				}
			}
		}
		if row.Volume != nil {
			line[7] = float64(*row.Volume) / 1000
		}
		has := map[string]bool{}
		for _, phrase := range row.Matched {
			has[phrase] = true
		}
		for _, phrase := range phrases {
			mark := ""
			if has[phrase] {
				mark = "✓"
			}
			line = append(line, mark)
		}
		_, detail := remark(row, run.Date)
		listed = append(listed, append(line, cell(texts(row)), detail))
	}
	if len(listed) == 0 {
		empty := make([]any, len(header))
		empty[0], empty[1] = "—", "沒有符合的股票"
		listed = append(listed, empty)
	}
	if err = sheet("通知清單", widths, header, listed); err != nil {
		return nil, err
	}

	drawn := [][]any{}
	for _, row := range rows {
		if len(row.Texts) == 0 {
			continue
		}
		in := "否"
		if len(row.Matched) > 0 {
			in = "是"
		}
		drawn = append(drawn, []any{row.Symbol, row.Name, in, cell(texts(row)), cell(tooltips(row))})
	}
	if err = sheet("全部標記", []float64{9, 16, 10, 48, 70}, []any{"代號", "名稱", "列入通知", "K 線上的文字", "滑鼠提示"}, drawn); err != nil {
		return nil, err
	}

	careful := [][]any{}
	for _, row := range rows {
		if state, detail := remark(row, run.Date); state != "" {
			careful = append(careful, []any{row.Symbol, row.Name, state, cell(detail)})
		}
	}
	if err = sheet("未完成與備註", []float64{9, 16, 14, 90}, []any{"代號", "名稱", "狀況", "說明"}, careful); err != nil {
		return nil, err
	}

	s := Summarize(rows)
	origin := "每日排程"
	if run.Origin == "manual" {
		origin = "手動執行"
	}
	if run.Sample > 0 {
		origin = fmt.Sprintf("抽樣試跑（範圍的前 %d 檔）", run.Sample)
	}
	watch := strings.Join(run.Markers, "、")
	if run.NotifyAll {
		watch = "不篩選：K 線上有任何文字就列入"
	}
	stamp := func(t *time.Time) string {
		if t == nil {
			return ""
		}
		return t.In(taipei).Format("2006-01-02 15:04:05")
	}
	engine := run.Runtime
	if len(engine) > 12 {
		engine = engine[:12]
	}
	info := [][]any{
		{"通知名稱", run.Name}, {"交易日", run.Date}, {"K 線週期", "日 K，取最新一根 K 棒上的文字"}, {"計算根數", run.Bars},
		{"股票範圍", run.Universe.Scope()}, {"通知的標記文字", cell(watch)}, {"執行方式", origin},
		{"範圍檔數", run.Total}, {"已計算", run.Done}, {"列入通知", s.Listed}, {"K 線上有文字", s.Drawn},
		{"執行失敗", s.Failed}, {"無當日 K 棒", s.Stale}, {"缺分鐘 K", s.MissingMinutes},
		{"開始時間", stamp(run.StartedAt)}, {"完成時間", stamp(run.CompletedAt)}, {"Pine 引擎版本", engine},
		{"說明", "由本站的 Pine v6 引擎計算，台股 v6 相容性仍在驗收，結果僅供參考。比對方式：K 線上的文字有一行包含勾選的標記文字，就列入通知。"},
	}
	if err = sheet("執行資訊", []float64{18, 100}, []any{"項目", "內容"}, info); err != nil {
		return nil, err
	}
	var out bytes.Buffer
	if err = book.Write(&out); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func copysign(magnitude, sign float64) float64 {
	if sign < 0 {
		return -magnitude
	}
	return magnitude
}

// Letter is the notification's mail: its subject line and its text. The text
// is an outline, a few lines long: how many stocks, and the phrases seen most.
// Which stocks is the workbook's to say.
func Letter(run Run, rows []Row) (title, body string) {
	if run.State == "failed" {
		// A script that stopped working must not look like a day without signals.
		title = fmt.Sprintf("Pine 腳本通知｜%s｜%s：執行失敗", run.Name, run.Date)
		body = fmt.Sprintf("「%s」%s 沒有算出結果，今天沒有通知清單。\n\n原因：%s\n\n請到網站的「Pine 腳本通知」檢查腳本與股票範圍，修正後可以按「立即執行」重跑這一天。", run.Name, run.Date, run.Error)
		return title, body
	}
	s := Summarize(rows)
	title = fmt.Sprintf("Pine 腳本通知｜%s｜%s：%d 檔符合", run.Name, run.Date, s.Listed)
	lines := []string{fmt.Sprintf("「%s」%s 日 K 計算完成。", run.Name, run.Date), "",
		fmt.Sprintf("範圍 %d 檔，%d 檔符合。", run.Total, s.Listed)}
	if most := mostSeen(rows, 5); most != "" {
		lines = append(lines, "出現最多的標記文字："+most+"。")
	}
	notes := []string{}
	if s.Failed > 0 {
		notes = append(notes, fmt.Sprintf("%d 檔執行失敗", s.Failed))
	}
	if s.Stale > 0 {
		notes = append(notes, fmt.Sprintf("%d 檔沒有當日 K 棒", s.Stale))
	}
	if s.MissingMinutes > 0 {
		notes = append(notes, fmt.Sprintf("%d 檔缺分鐘 K", s.MissingMinutes))
	}
	if len(notes) > 0 {
		lines = append(lines, "另有 "+strings.Join(notes, "、")+"。")
	}
	lines = append(lines, "", "完整清單請看附件 Excel。")
	return title, strings.Join(lines, "\n")
}

// mostSeen names the phrases that listed the most stocks, with their counts:
// "加空 4 檔、帶量主攻 3 檔". Phrases with the same count keep the order in
// which the stocks first showed them.
func mostSeen(rows []Row, limit int) string {
	counts, order := map[string]int{}, []string{}
	for _, row := range rows {
		for _, phrase := range row.Matched {
			if counts[phrase] == 0 {
				order = append(order, phrase)
			}
			counts[phrase]++
		}
	}
	sort.SliceStable(order, func(a, b int) bool { return counts[order[a]] > counts[order[b]] })
	if len(order) > limit {
		order = order[:limit]
	}
	parts := make([]string, 0, len(order))
	for _, phrase := range order {
		// A whole line of a label can be long; the outline names its start.
		shown := phrase
		if text := []rune(phrase); len(text) > 24 {
			shown = string(text[:24]) + "…"
		}
		parts = append(parts, fmt.Sprintf("%s %d 檔", shown, counts[phrase]))
	}
	return strings.Join(parts, "、")
}

// FileName is the workbook's name in the mail and on download: plain ASCII,
// which every mail program shows as it is.
func FileName(run Run) string {
	return fmt.Sprintf("pine-notify-%s-%d.xlsx", strings.ReplaceAll(run.Date, "-", ""), run.RuleID)
}

const WorkbookType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
