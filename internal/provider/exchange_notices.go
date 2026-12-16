package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"twstock/internal/store"
)

// The exchanges' attention and disposition lists (公布注意／處置有價證券) and
// their lists of securities one attention away from disposition
// (公布注意累計次數可能達處置標準之有價證券). The attention and disposition
// lists answer any date range (back to 2010 at least); the candidate lists
// only today's. The TWSE OpenAPI copies lag the website, so the website's
// JSON is read. Checked 2026-12-11.
const (
	TWSENoticeURL    = "https://www.twse.com.tw/rwd/zh/announcement/notice"
	TWSEPunishURL    = "https://www.twse.com.tw/rwd/zh/announcement/punish"
	TWSENoteTransURL = "https://www.twse.com.tw/rwd/zh/announcement/notetrans"
	TPExAttentionURL = "https://www.tpex.org.tw/www/zh-tw/bulletin/attention"
	TPExDisposalURL  = "https://www.tpex.org.tw/www/zh-tw/bulletin/disposal"
	TPExWarningURL   = "https://www.tpex.org.tw/www/zh-tw/bulletin/warning"
)

// AttentionNotice is one security's attention announcement of a day, with
// the 款 of the exchange's 第四條 its description names.
type AttentionNotice struct {
	Market, Date, Symbol, Name string
	Clauses                    []int
	Description                string
	Close, PE                  *float64
}

// Counted tells whether the announcement counts toward disposition: only
// 第一款 to 第八款 do (第六條).
func (n AttentionNotice) Counted() bool {
	for _, c := range n.Clauses {
		if c >= 1 && c <= 8 {
			return true
		}
	}
	return false
}

// DispositionNotice is one disposition announcement: the period starts on
// the business day after the announcement.
type DispositionNotice struct {
	Market, Announced, Symbol, Name string
	Condition, Measure              string
	Start, End                      string
	Content                         string
	// Repeat is a second or later disposition within 30 business days.
	Repeat bool
	// DayTrade is a period stretched for 第十三款 (當日沖銷).
	DayTrade bool
	// MatchMinutes is the matching interval the content states, 0 unknown.
	MatchMinutes int
	// Prepay is "partial" (orders of 10 lots, or 30 a day), "all" or "".
	Prepay string
}

// DispositionCandidate is one security of a day's candidate list.
type DispositionCandidate struct {
	Market, Date, Symbol, Name, Situation string
}

func (o *Official) noticeGet(ctx context.Context, address string) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", address, nil)
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("交易所公告連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("交易所公告 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 16<<20))
}

// AttentionNotices reads a market's attention announcements of a range.
func (o *Official) AttentionNotices(ctx context.Context, market string, from, to time.Time) ([]AttentionNotice, error) {
	switch market {
	case "twse":
		body, err := o.noticeGet(ctx, TWSENoticeURL+"?querytype=1&startDate="+from.Format("20060102")+"&endDate="+to.Format("20060102")+"&response=json")
		if err != nil {
			return nil, err
		}
		return ParseTWSENotice(body)
	case "tpex":
		body, err := o.noticeGet(ctx, TPExAttentionURL+"?startDate="+from.Format("2006/01/02")+"&endDate="+to.Format("2006/01/02")+"&type=all&order=date&response=json")
		if err != nil {
			return nil, err
		}
		return ParseTPExAttention(body)
	}
	return nil, fmt.Errorf("市場 %q 沒有注意股公告", market)
}

// DispositionNotices reads a market's disposition announcements of a range
// of announcement dates.
func (o *Official) DispositionNotices(ctx context.Context, market string, from, to time.Time) ([]DispositionNotice, error) {
	switch market {
	case "twse":
		body, err := o.noticeGet(ctx, TWSEPunishURL+"?startDate="+from.Format("20060102")+"&endDate="+to.Format("20060102")+"&response=json")
		if err != nil {
			return nil, err
		}
		return ParseTWSEPunish(body)
	case "tpex":
		body, err := o.noticeGet(ctx, TPExDisposalURL+"?startDate="+from.Format("2006/01/02")+"&endDate="+to.Format("2006/01/02")+"&type=all&order=date&response=json")
		if err != nil {
			return nil, err
		}
		return ParseTPExDisposal(body)
	}
	return nil, fmt.Errorf("市場 %q 沒有處置股公告", market)
}

// DispositionCandidates reads a market's candidate list, which is only
// published for the latest business day: the date is the list's own.
func (o *Official) DispositionCandidates(ctx context.Context, market string) (string, []DispositionCandidate, error) {
	switch market {
	case "twse":
		body, err := o.noticeGet(ctx, TWSENoteTransURL+"?response=json")
		if err != nil {
			return "", nil, err
		}
		return ParseTWSENoteTrans(body)
	case "tpex":
		body, err := o.noticeGet(ctx, TPExWarningURL+"?response=json")
		if err != nil {
			return "", nil, err
		}
		return ParseTPExWarning(body)
	}
	return "", nil, fmt.Errorf("市場 %q 沒有處置候選名單", market)
}

var (
	clausePattern   = regexp.MustCompile(`[﹝(（〔\[]第([一二三四五六七八九十]+)款[﹞)）〕\]]`)
	rocDayPattern   = regexp.MustCompile(`(\d{2,3})\s*[./年]\s*(\d{1,2})\s*[./月]\s*(\d{1,2})`)
	tagPattern      = regexp.MustCompile(`<[^>]*>`)
	minutesPattern  = regexp.MustCompile(`約每([0-9０-９一二三四五六七八九十]+)分鐘`)
	partialPrepay   = regexp.MustCompile(`單筆達(十|10|１０)交易單位`)
	tpexNameLinkTag = regexp.MustCompile(`\([^)]*(\.html|/)[^)]*\)\s*$`)
)

// chineseNumber reads 一 to 九十九.
func chineseNumber(s string) int {
	digits := map[rune]int{'一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
	r := []rune(s)
	switch {
	case len(r) == 1 && r[0] == '十':
		return 10
	case len(r) == 1:
		return digits[r[0]]
	case len(r) == 2 && r[0] == '十':
		return 10 + digits[r[1]]
	case len(r) == 2 && r[1] == '十':
		return digits[r[0]] * 10
	case len(r) == 3 && r[1] == '十':
		return digits[r[0]]*10 + digits[r[2]]
	}
	return 0
}

// AttentionClauses lists the 款 an attention description names, in order,
// once each. Both exchanges' bracket styles are read.
func AttentionClauses(text string) []int {
	var out []int
	seen := map[int]bool{}
	for _, m := range clausePattern.FindAllStringSubmatch(text, -1) {
		if n := chineseNumber(m[1]); n > 0 && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	return out
}

// rocDay reads a Minguo date written 115.12.09, 115/12/09, *115/12/11 or
// 115年12月11日.
func rocDay(text string) (string, error) {
	m := rocDayPattern.FindStringSubmatch(text)
	if m == nil {
		return "", fmt.Errorf("民國日期 %q 無效", text)
	}
	year, _ := strconv.Atoi(m[1])
	month, _ := strconv.Atoi(m[2])
	day, _ := strconv.Atoi(m[3])
	t := time.Date(year+1911, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	if t.Month() != time.Month(month) || t.Day() != day {
		return "", fmt.Errorf("民國日期 %q 無效", text)
	}
	return t.Format(time.DateOnly), nil
}

// rocPeriod reads a period written 115/11/25～115/12/01 or 115/12/11~115/12/17.
func rocPeriod(text string) (string, string, error) {
	m := rocDayPattern.FindAllString(text, -1)
	if len(m) != 2 {
		return "", "", fmt.Errorf("處置期間 %q 無效", text)
	}
	start, err := rocDay(m[0])
	if err != nil {
		return "", "", err
	}
	end, err := rocDay(m[1])
	return start, end, err
}

func plainText(s string) string {
	s = strings.ReplaceAll(s, "<br>", "\n")
	s = tagPattern.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

var situationBreak = regexp.MustCompile(`(?i)\s*<br\s*/?>\s*`)

// CandidateSituation is a candidate list's 累計情形 as one line of text: TPEx
// joins a stock's two counts with <br> ("…連續四次<br>…已有五次"), which
// the page and the evening mail show as "…連續四次，…已有五次".
func CandidateSituation(s string) string {
	s = situationBreak.ReplaceAllString(strings.TrimSpace(s), "，")
	s = tagPattern.ReplaceAllString(s, "")
	return strings.Trim(strings.TrimSpace(s), "，")
}

func noticeNumber(s string) *float64 {
	s = strings.ReplaceAll(strings.TrimSpace(s), ",", "")
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return nil
	}
	return &v
}

func cell(row []any, i int) string {
	if i < 0 || i >= len(row) {
		return ""
	}
	switch v := row[i].(type) {
	case string:
		return strings.TrimSpace(v)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case nil:
		return ""
	}
	return strings.TrimSpace(fmt.Sprint(row[i]))
}

func columns(fields []string, names ...string) (map[string]int, error) {
	at := map[string]int{}
	for i, f := range fields {
		at[strings.TrimSpace(f)] = i
	}
	for _, n := range names {
		if _, ok := at[n]; !ok {
			return nil, fmt.Errorf("欄位 %s 不在 %v", n, fields)
		}
	}
	return at, nil
}

type twsePage struct {
	Stat   string   `json:"stat"`
	Title  string   `json:"title"`
	Fields []string `json:"fields"`
	Data   [][]any  `json:"data"`
}

type tpexPage struct {
	Stat   string `json:"stat"`
	Tables []struct {
		Fields []string `json:"fields"`
		Data   [][]any  `json:"data"`
		Date   any      `json:"date"`
	} `json:"tables"`
}

func readTWSE(body []byte, what string) (*twsePage, error) {
	var page twsePage
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("證交所%s格式不符", what)
	}
	if !strings.EqualFold(page.Stat, "OK") {
		if strings.Contains(page.Stat, "沒有符合條件") {
			return &twsePage{Stat: "OK"}, nil
		}
		return nil, fmt.Errorf("證交所%s：%s", what, page.Stat)
	}
	return &page, nil
}

func readTPEx(body []byte, what string) (*tpexPage, error) {
	var page tpexPage
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("櫃買中心%s格式不符", what)
	}
	if !strings.EqualFold(page.Stat, "ok") || len(page.Tables) == 0 {
		return nil, fmt.Errorf("櫃買中心%s：%s", what, page.Stat)
	}
	return &page, nil
}

func attentionRows(market string, fields []string, data [][]any, dateField string) ([]AttentionNotice, error) {
	at, err := columns(fields, "證券代號", "證券名稱", "注意交易資訊", dateField, "收盤價", "本益比")
	if err != nil {
		return nil, err
	}
	out := make([]AttentionNotice, 0, len(data))
	for _, row := range data {
		symbol := cell(row, at["證券代號"])
		if symbol == "" {
			continue
		}
		date, err := rocDay(cell(row, at[dateField]))
		if err != nil {
			return nil, err
		}
		raw := cell(row, at["注意交易資訊"])
		out = append(out, AttentionNotice{Market: market, Date: date, Symbol: symbol, Name: cell(row, at["證券名稱"]),
			Clauses: AttentionClauses(raw), Description: plainText(raw),
			Close: noticeNumber(cell(row, at["收盤價"])), PE: noticeNumber(cell(row, at["本益比"]))})
	}
	return out, nil
}

// ParseTWSENotice reads the exchange's attention list.
func ParseTWSENotice(body []byte) ([]AttentionNotice, error) {
	page, err := readTWSE(body, "注意股公告")
	if err != nil || len(page.Data) == 0 {
		return nil, err
	}
	return attentionRows("twse", page.Fields, page.Data, "日期")
}

// ParseTPExAttention reads TPEx's attention list.
func ParseTPExAttention(body []byte) ([]AttentionNotice, error) {
	page, err := readTPEx(body, "注意股公告")
	if err != nil {
		return nil, err
	}
	t := page.Tables[0]
	if len(t.Data) == 0 {
		return nil, nil
	}
	return attentionRows("tpex", t.Fields, t.Data, "公告日期")
}

func matchMinutes(content string) int {
	m := minutesPattern.FindStringSubmatch(content)
	if m == nil {
		return 0
	}
	s := strings.Map(func(r rune) rune {
		if r >= '０' && r <= '９' {
			return '0' + (r - '０')
		}
		return r
	}, m[1])
	if n, err := strconv.Atoi(s); err == nil {
		return n
	}
	return chineseNumber(s)
}

func prepay(content string) string {
	switch {
	case partialPrepay.MatchString(content):
		return "partial"
	case strings.Contains(content, "收取全部") || strings.Contains(content, "全部之買進價金") || strings.Contains(content, "預收款券"):
		return "all"
	}
	return ""
}

func dispositionRow(market, announced, symbol, name, condition, measure, period, content string) (DispositionNotice, error) {
	start, end, err := rocPeriod(period)
	if err != nil {
		return DispositionNotice{}, err
	}
	content = plainText(content)
	return DispositionNotice{Market: market, Announced: announced, Symbol: symbol, Name: name,
		Condition: condition, Measure: measure, Start: start, End: end, Content: content,
		Repeat:       strings.Contains(measure, "第二次") || strings.Contains(measure, "再次"),
		DayTrade:     strings.Contains(condition, "沖銷"),
		MatchMinutes: matchMinutes(content), Prepay: prepay(content)}, nil
}

// ParseTWSEPunish reads the exchange's disposition list. A leading * on the
// announcement date marks the day's new announcements.
func ParseTWSEPunish(body []byte) ([]DispositionNotice, error) {
	page, err := readTWSE(body, "處置股公告")
	if err != nil || len(page.Data) == 0 {
		return nil, err
	}
	at, err := columns(page.Fields, "公布日期", "證券代號", "證券名稱", "處置條件", "處置起迄時間", "處置措施", "處置內容")
	if err != nil {
		return nil, err
	}
	var out []DispositionNotice
	for _, row := range page.Data {
		symbol := cell(row, at["證券代號"])
		if symbol == "" {
			continue
		}
		announced, err := rocDay(cell(row, at["公布日期"]))
		if err != nil {
			return nil, err
		}
		d, err := dispositionRow("twse", announced, symbol, cell(row, at["證券名稱"]), cell(row, at["處置條件"]),
			cell(row, at["處置措施"]), cell(row, at["處置起迄時間"]), cell(row, at["處置內容"]))
		if err != nil {
			return nil, fmt.Errorf("%s %s：%w", symbol, announced, err)
		}
		out = append(out, d)
	}
	return out, nil
}

// ParseTPExDisposal reads TPEx's disposition list. Its names carry a link
// in brackets; rows without a code are separators.
func ParseTPExDisposal(body []byte) ([]DispositionNotice, error) {
	page, err := readTPEx(body, "處置股公告")
	if err != nil {
		return nil, err
	}
	t := page.Tables[0]
	if len(t.Data) == 0 {
		return nil, nil
	}
	at, err := columns(t.Fields, "公布日期", "證券代號", "證券名稱", "處置起訖時間", "處置原因", "處置措施", "處置內容")
	if err != nil {
		return nil, err
	}
	var out []DispositionNotice
	for _, row := range t.Data {
		symbol := cell(row, at["證券代號"])
		if symbol == "" {
			continue
		}
		announced, err := rocDay(cell(row, at["公布日期"]))
		if err != nil {
			return nil, err
		}
		name := strings.TrimSpace(tpexNameLinkTag.ReplaceAllString(cell(row, at["證券名稱"]), ""))
		d, err := dispositionRow("tpex", announced, symbol, name, cell(row, at["處置原因"]),
			cell(row, at["處置措施"]), cell(row, at["處置起訖時間"]), cell(row, at["處置內容"]))
		if err != nil {
			return nil, fmt.Errorf("%s %s：%w", symbol, announced, err)
		}
		out = append(out, d)
	}
	return out, nil
}

func candidateRows(market, date string, fields []string, data [][]any) ([]DispositionCandidate, error) {
	at, err := columns(fields, "證券代號", "證券名稱")
	if err != nil {
		return nil, err
	}
	situation := -1
	for i, f := range fields {
		if strings.Contains(f, "情形") {
			situation = i
		}
	}
	var out []DispositionCandidate
	for _, row := range data {
		if symbol := cell(row, at["證券代號"]); symbol != "" {
			out = append(out, DispositionCandidate{Market: market, Date: date, Symbol: symbol, Name: cell(row, at["證券名稱"]), Situation: CandidateSituation(cell(row, situation))})
		}
	}
	return out, nil
}

// ParseTWSENoteTrans reads the exchange's candidate list; its date is in
// the title.
func ParseTWSENoteTrans(body []byte) (string, []DispositionCandidate, error) {
	page, err := readTWSE(body, "處置候選名單")
	if err != nil {
		return "", nil, err
	}
	if page.Title == "" && len(page.Data) == 0 {
		return "", nil, nil
	}
	date, err := rocDay(page.Title)
	if err != nil {
		return "", nil, fmt.Errorf("證交所處置候選名單沒有日期：%q", page.Title)
	}
	rows, err := candidateRows("twse", date, page.Fields, page.Data)
	return date, rows, err
}

// ParseTPExWarning reads TPEx's candidate list; its date is the table's.
func ParseTPExWarning(body []byte) (string, []DispositionCandidate, error) {
	page, err := readTPEx(body, "處置候選名單")
	if err != nil {
		return "", nil, err
	}
	t := page.Tables[0]
	raw := strings.TrimSpace(fmt.Sprint(t.Date))
	if f, ok := t.Date.(float64); ok {
		raw = strconv.FormatFloat(f, 'f', 0, 64)
	}
	day, err := time.Parse("20060102", raw)
	if err != nil {
		return "", nil, fmt.Errorf("櫃買中心處置候選名單沒有日期：%q", raw)
	}
	date := day.Format(time.DateOnly)
	rows, err := candidateRows("tpex", date, t.Fields, t.Data)
	return date, rows, err
}
