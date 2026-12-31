// Package marketcalendar says of each day whether the stock market trades and
// why not, and what else falls on it (股市行事曆; user, 2026-12-31).
package marketcalendar

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// Taipei is the exchange's time.
var Taipei = time.FixedZone("Asia/Taipei", 8*3600)

// The kinds of a closed day, as market_closures keeps them. KindOpen is a
// trading day the schedule names: the first or the last before a holiday.
const (
	KindHoliday    = "holiday"
	KindNewYear    = "new_year"
	KindSettlement = "settlement"
	KindDisaster   = "disaster"
	KindOpen       = "open"
)

// Closure is what a source says of a day.
type Closure struct {
	Date, Kind, Name, Note string
}

const (
	scheduleURL     = "https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule"
	schedulePage    = "https://www.twse.com.tw/zh/trading/holiday.html"
	newsURL         = "https://www.twse.com.tw/rwd/zh/news/"
	newsPage        = "https://www.twse.com.tw/zh/about/news/news/content.html?"
	workURL         = "https://www.dgpa.gov.tw/typh/daily/nds.html"
	twseForecastURL = "https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL"
	tpexForecastURL = "https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost"
)

// Source reads the public pages; tests give it a client of their own.
type Source struct {
	HTTP *http.Client
	// Store shares the requests of an exchange with the site's other readers.
	Store *store.Store
}

func (s Source) get(ctx context.Context, address string, limit int64) ([]byte, error) {
	cooldown := time.Duration(0)
	if s.Store != nil {
		release, err := s.Store.SourceRequest(ctx, address)
		if err != nil {
			return nil, err
		}
		defer func() { release(cooldown) }()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	client := s.HTTP
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("來源回應 %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, limit))
}

func (s Source) table(ctx context.Context, address string) (rows [][]any, err error) {
	raw, err := s.get(ctx, address, 8<<20)
	if err != nil {
		return nil, err
	}
	var out struct {
		Stat string  `json:"stat"`
		Data [][]any `json:"data"`
	}
	if err = json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("來源格式不符")
	}
	if !strings.EqualFold(out.Stat, "ok") {
		return nil, fmt.Errorf("來源沒有回應資料")
	}
	return out.Data, nil
}

func cell(row []any, i int) string {
	if i >= len(row) {
		return ""
	}
	text, _ := row[i].(string)
	return strings.TrimSpace(text)
}

// Schedule is the exchange's calendar of a year, empty until it is published.
func (s Source) Schedule(ctx context.Context, year int) ([]Closure, error) {
	rows, err := s.table(ctx, fmt.Sprintf("%s?date=%d0101&response=json", scheduleURL, year))
	if err != nil {
		return nil, err
	}
	out := []Closure{}
	for _, row := range rows {
		c, ok := scheduled(cell(row, 0), cell(row, 1), cell(row, 2))
		if !ok {
			return nil, fmt.Errorf("休市表含無效日期")
		}
		if !strings.HasPrefix(c.Date, strconv.Itoa(year)) {
			return nil, fmt.Errorf("休市表的年度不符")
		}
		out = append(out, c)
	}
	return out, nil
}

var (
	breaks    = regexp.MustCompile(`(?i)<br\s*/?>|[\r\n]+`)
	spaces    = regexp.MustCompile(`\s+`)
	yearAhead = regexp.MustCompile(`^\d{2,3}年`)
	madeUp    = regexp.MustCompile(`([^。；]*)補假`)
	moved     = regexp.MustCompile(`([^。；，]*)調整放假`)
)

// scheduled reads a row of the schedule. A row of a day before 春節 may be
// named the last trading day though its note says there is no trading, only
// settlement (2021 and 2022).
func scheduled(date, name, note string) (Closure, bool) {
	at, err := time.Parse(time.DateOnly, date)
	if err != nil || name == "" {
		return Closure{}, false
	}
	note = strings.TrimSpace(spaces.ReplaceAllString(breaks.ReplaceAllString(note, " "), " "))
	name = strings.TrimRight(yearAhead.ReplaceAllString(spaces.ReplaceAllString(name, " "), ""), "。 ")
	c := Closure{Date: date, Kind: KindHoliday, Name: name, Note: note}
	own := fmt.Sprintf("%d月%d日", at.Month(), at.Day())
	switch {
	case strings.Contains(name, "無交易"), strings.Contains(name, "最後交易") && strings.HasPrefix(note, own) && strings.Contains(note, "無交易"):
		c.Kind, c.Name = KindSettlement, "不交易，只辦交割"
		if note == "" {
			c.Note = "市場無交易，僅辦理結算交割作業。"
		}
		return c, true
	case strings.Contains(name, "開始交易"), strings.Contains(name, "最後交易"), strings.Contains(name, "補行交易"):
		c.Kind = KindOpen
		return c, true
	case strings.Contains(name, "春節"), strings.Contains(name, "除夕"):
		c.Kind = KindNewYear
	}
	says := func(pattern *regexp.Regexp) bool {
		for _, m := range pattern.FindAllStringSubmatch(note, -1) {
			// The days given are the last ones before the words: 「2月13日及
			// 2月14日適逢星期六及日，2月15日（星期一）及2月16日（星期二）補假」.
			part := m[1]
			if i := strings.LastIndexAny(part, "，於"); i >= 0 {
				part = part[i:]
			}
			if strings.Contains(part, own) && !strings.Contains(part, "1"+own) {
				return true
			}
		}
		return false
	}
	if says(madeUp) {
		c.Name += "（補假）"
	} else if says(moved) {
		c.Name += "（調整放假）"
	}
	return c, true
}

// Notice is the exchange's word that it does not open on a day it had meant to.
type Notice struct {
	Date, ID string
}

var closedNotice = regexp.MustCompile(`集中交易市場\s*(\d{2,4})年(\d{1,2})月(\d{1,2})日.{0,4}休市`)

// Notices are the exchange's news of the days from..to that say so.
func (s Source) Notices(ctx context.Context, from, to time.Time) ([]Notice, error) {
	rows, err := s.table(ctx, fmt.Sprintf("%snewsList?response=json&startDate=%s&endDate=%s", newsURL, from.Format("20060102"), to.Format("20060102")))
	if err != nil {
		return nil, err
	}
	out := []Notice{}
	for _, row := range rows {
		m := closedNotice.FindStringSubmatch(cell(row, 1))
		if m == nil {
			continue
		}
		year, _ := strconv.Atoi(m[1])
		if year < 1000 {
			year += 1911
		}
		month, _ := strconv.Atoi(m[2])
		day, _ := strconv.Atoi(m[3])
		at := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
		if at.Day() != day || int(at.Month()) != month {
			continue
		}
		out = append(out, Notice{at.Format(time.DateOnly), cell(row, 3)})
	}
	return out, nil
}

// Published is when a piece of the exchange's news came out.
func (s Source) Published(ctx context.Context, id string) (time.Time, error) {
	raw, err := s.get(ctx, newsURL+"newsDetail?response=json&id="+id, 1<<20)
	if err != nil {
		return time.Time{}, err
	}
	var out struct {
		Date string `json:"date"`
	}
	if err = json.Unmarshal(raw, &out); err != nil {
		return time.Time{}, err
	}
	return time.ParseInLocation("200601021504", out.Date, Taipei)
}

// Work is what 臺北市 said of going to work: Day is the page's today.
type Work struct {
	Day             string
	Today, Tomorrow bool // stops the whole day, or its morning
}

var (
	workDay   = regexp.MustCompile(`(?s)Header_YMD"[^>]*>\s*(\d{2,3})年\s*(\d{1,2})月\s*(\d{1,2})日`)
	workCity  = regexp.MustCompile(`(?s)city_Name[^>]*>\s*<FONT[^>]*>\s*臺北市\s*</FONT>\s*</TD>\s*<TD[^>]*>(.*?)</TD>`)
	workLine  = regexp.MustCompile(`(?s)<FONT[^>]*>(.*?)</FONT>`)
	workStops = regexp.MustCompile(`^(今天|明天)(?:上午)?停止上班`)
)

// Work reads 行政院人事行政總處's page. The market closes for the day when
// 臺北市 stops work the whole day or in the morning (證交所天然災害侵襲處理措施
// 第一條); a school, a district, another city or the afternoon alone does not
// close it.
func (s Source) Work(ctx context.Context) (Work, error) {
	raw, err := s.get(ctx, workURL, 4<<20)
	if err != nil {
		return Work{}, err
	}
	return parseWork(string(raw))
}

func parseWork(page string) (Work, error) {
	m := workDay.FindStringSubmatch(page)
	if m == nil {
		return Work{}, fmt.Errorf("停班頁格式不符")
	}
	n := [3]int{}
	for i := range n {
		n[i], _ = strconv.Atoi(m[i+1])
	}
	out := Work{Day: time.Date(n[0]+1911, time.Month(n[1]), n[2], 0, 0, 0, 0, time.UTC).Format(time.DateOnly)}
	city := workCity.FindStringSubmatch(page)
	if city == nil {
		return out, nil
	}
	for _, line := range workLine.FindAllStringSubmatch(city[1], -1) {
		switch m := workStops.FindStringSubmatch(spaces.ReplaceAllString(html.UnescapeString(line[1]), "")); {
		case m == nil:
		case m[1] == "今天":
			out.Today = true
		default:
			out.Tomorrow = true
		}
	}
	return out, nil
}

// Forecast is a stock's coming ex-date on its exchange's list; Kind is 息, 權
// or 權息.
type Forecast struct {
	Market, Symbol, Date, Kind, Name string
	Cash, Stock                      *float64
}

// Forecasts are both exchanges' lists, by market.
func (s Source) Forecasts(ctx context.Context, market string) ([]Forecast, error) {
	address, date, symbol, name, kind, stock := twseForecastURL, "Date", "Code", "Name", "Exdividend", "StockDividendRatio"
	if market == "tpex" {
		address, date, symbol, name, kind = tpexForecastURL, "ExRrightsExDividendDate", "SecuritiesCompanyCode", "CompanyName", "ExRrightsExDividend"
	}
	raw, err := s.get(ctx, address, 8<<20)
	if err != nil {
		return nil, err
	}
	var rows []map[string]any
	if err = json.Unmarshal(raw, &rows); err != nil {
		return nil, fmt.Errorf("除權息預告表格式不符")
	}
	number := func(v string) *float64 {
		n, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || n <= 0 {
			return nil
		}
		return &n
	}
	out := []Forecast{}
	for _, r := range rows {
		at := provider.S(r, date)
		if len(at) != 7 || provider.S(r, symbol) == "" {
			continue
		}
		year, err := strconv.Atoi(at[:3])
		if err != nil {
			continue
		}
		at = fmt.Sprintf("%04d-%s-%s", year+1911, at[3:5], at[5:])
		if _, err = time.Parse(time.DateOnly, at); err != nil {
			continue
		}
		f := Forecast{Market: market, Symbol: provider.S(r, symbol), Date: at, Name: provider.S(r, name),
			Kind: strings.TrimPrefix(provider.S(r, kind), "除"), Cash: number(provider.S(r, "CashDividend")), Stock: number(provider.S(r, stock))}
		if !slices.Contains([]string{"息", "權", "權息"}, f.Kind) {
			continue
		}
		out = append(out, f)
	}
	return out, nil
}
