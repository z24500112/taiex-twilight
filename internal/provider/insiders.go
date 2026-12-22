package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"twstock/internal/store"
)

// InsiderHolding is one line of an issuer's monthly insider holdings report:
// a director, supervisor, manager or major shareholder (or a representative of
// a juristic director) with the shares held in their own name and by their
// spouses, minor children and nominees (related parties).
type InsiderHolding struct {
	Symbol    string
	Month     string // the month's last day
	Published string // the exchange's report date
	Title     string
	Name      string
	Shares    int64
	Related   int64
}

// InsiderFeeds are the exchanges' open data of the latest monthly insider
// holdings: TWSE t187ap11_L for listed and TPEx mopsfin_t187ap11_O for OTC
// stocks. Each holds only the latest month.
var InsiderFeeds = map[string]string{
	"twse": "https://openapi.twse.com.tw/v1/opendata/t187ap11_L",
	"tpex": "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap11_O",
}

func (o *Official) InsiderHoldings(ctx context.Context, market string) ([]InsiderHolding, error) {
	u, ok := InsiderFeeds[market]
	if !ok {
		return nil, fmt.Errorf("沒有 %s 的內部人持股來源", market)
	}
	body, err := o.listingBody(ctx, u)
	if err != nil {
		return nil, err
	}
	return parseInsiderHoldings(body)
}

func parseInsiderHoldings(body []byte) ([]InsiderHolding, error) {
	var records []map[string]string
	if err := json.Unmarshal(body, &records); err != nil {
		return nil, err
	}
	// TWSE names a column with a trailing space ("選任時持股 "): read every
	// key trimmed.
	field := func(record map[string]string, name string) string {
		for key, value := range record {
			if strings.TrimSpace(key) == name {
				return strings.TrimSpace(value)
			}
		}
		return ""
	}
	shares := func(record map[string]string, name string) (int64, error) {
		raw := strings.ReplaceAll(field(record, name), ",", "")
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			return 0, fmt.Errorf("內部人持股 %s %q 無效", name, raw)
		}
		return n, nil
	}
	rows := make([]InsiderHolding, 0, len(records))
	for _, record := range records {
		published, err := rocDate(field(record, "出表日期"))
		if err != nil {
			return nil, err
		}
		month, err := rocMonthEnd(field(record, "資料年月"))
		if err != nil {
			return nil, err
		}
		row := InsiderHolding{Symbol: field(record, "公司代號"), Month: month, Published: published,
			Title: field(record, "職稱"), Name: field(record, "姓名")}
		if row.Symbol == "" || row.Name == "" {
			return nil, fmt.Errorf("內部人持股缺公司代號或姓名")
		}
		if row.Published <= row.Month {
			return nil, fmt.Errorf("%s 內部人持股出表日期 %s 不晚於資料月份 %s", row.Symbol, row.Published, row.Month)
		}
		if row.Shares, err = shares(record, "目前持股"); err != nil {
			return nil, err
		}
		if row.Related, err = shares(record, "內部人關係人目前持股合計"); err != nil {
			return nil, err
		}
		rows = append(rows, row)
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("內部人持股清單為空")
	}
	return rows, nil
}

// InsiderHeld is the shares an issuer's insiders hold with their related
// parties. A person listed under several titles (chairman and president, a
// director that is also the major shareholder) is counted once.
func InsiderHeld(rows []InsiderHolding) int64 {
	type holding struct{ shares, related int64 }
	people := map[string]holding{}
	for _, row := range rows {
		h := people[row.Name]
		h.shares, h.related = max(h.shares, row.Shares), max(h.related, row.Related)
		people[row.Name] = h
	}
	var held int64
	for _, h := range people {
		held += h.shares + h.related
	}
	return held
}

// rocDate reads a Minguo date such as 1151120 (2026-11-20).
func rocDate(text string) (string, error) {
	if len(text) != 7 {
		return "", fmt.Errorf("民國日期 %q 無效", text)
	}
	year, err := strconv.Atoi(text[:3])
	if err != nil {
		return "", fmt.Errorf("民國日期 %q 無效", text)
	}
	day, err := time.Parse("20060102", strconv.Itoa(year+1911)+text[3:])
	if err != nil {
		return "", fmt.Errorf("民國日期 %q 無效", text)
	}
	return day.Format(time.DateOnly), nil
}

// rocMonthEnd reads a Minguo month such as 11510 as its last day (2026-10-31).
func rocMonthEnd(text string) (string, error) {
	if len(text) != 5 {
		return "", fmt.Errorf("民國年月 %q 無效", text)
	}
	year, err := strconv.Atoi(text[:3])
	month, err2 := strconv.Atoi(text[3:])
	if err != nil || err2 != nil || month < 1 || month > 12 {
		return "", fmt.Errorf("民國年月 %q 無效", text)
	}
	return time.Date(year+1911, time.Month(month)+1, 0, 0, 0, 0, 0, time.UTC).Format(time.DateOnly), nil
}

// InsiderHistoryURL serves one company's monthly insider holdings report of
// any past month on MOPS (stapap1, 董監事持股餘額明細資料), back to 1997-11.
const InsiderHistoryURL = "https://mopsov.twse.com.tw/mops/web/ajax_stapap1"

// ErrNoInsiderReport reports that MOPS has no insider holdings report of the
// company for the month.
var ErrNoInsiderReport = errors.New("觀測站查無該月董監事持股申報")

// ErrInsiderDelisted reports a company MOPS has no page for because it has
// been delisted: "該 3682 上市公司已下市！" (亞太電, delisted 2023-12-15),
// whatever the month asked. It is a kind of ErrNoInsiderReport.
var ErrInsiderDelisted = fmt.Errorf("觀測站不提供已下市（櫃）公司的董監事持股歷史：%w", ErrNoInsiderReport)

var (
	insiderHistoryMonth = regexp.MustCompile(`資料年月[:：]\s*(\d{5})`)
	insiderHistoryRow   = regexp.MustCompile(`(?is)<tr class='(?:odd|even)'[^>]*>(.*?)</tr>`)
	// "不繼續公開發行": a company that has left public offering (8183 精星
	// on 2026-12-10) has no page for any month.
	insiderHistoryEmpty = []string{"查無", "僅提供", "無此公司", "不存在", "尚未申報", "無應揭露", "不繼續公開發行"}
	// A delisted company's page, for any month: "上市公司已下市！" or
	// "上櫃公司已下櫃！".
	insiderHistoryDelisted = []string{"已下市", "已下櫃"}
)

// ParseInsiderHistory reads a stapap1 page of symbol for the month ending on
// monthEnd. MOPS states no report date for a past month: Published is left
// empty. A page of another month, or one without a report, is
// ErrNoInsiderReport; a page of neither kind is an error.
func ParseInsiderHistory(page []byte, symbol, monthEnd string) ([]InsiderHolding, error) {
	text := string(page)
	m := insiderHistoryMonth.FindStringSubmatch(text)
	if m == nil {
		for _, phrase := range insiderHistoryDelisted {
			if strings.Contains(text, phrase) {
				return nil, ErrInsiderDelisted
			}
		}
		for _, phrase := range insiderHistoryEmpty {
			if strings.Contains(text, phrase) {
				return nil, ErrNoInsiderReport
			}
		}
		return nil, fmt.Errorf("觀測站董監事持股頁面格式不符")
	}
	month, err := rocMonthEnd(m[1])
	if err != nil {
		return nil, err
	}
	if month != monthEnd {
		return nil, ErrNoInsiderReport
	}
	var rows []InsiderHolding
	for _, row := range insiderHistoryRow.FindAllStringSubmatch(text, -1) {
		var cells []string
		for _, cell := range mopsCell.FindAllStringSubmatch(row[1], -1) {
			cells = append(cells, strings.TrimSpace(html.UnescapeString(mopsTag.ReplaceAllString(cell[1], ""))))
		}
		if len(cells) < 7 {
			continue
		}
		parse := func(cell string) (int64, error) {
			raw := strings.ReplaceAll(cell, ",", "")
			n, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || n < 0 {
				return 0, fmt.Errorf("%s 董監事持股 %q 無效", symbol, cell)
			}
			return n, nil
		}
		line := InsiderHolding{Symbol: symbol, Month: month, Title: cells[0], Name: cells[1]}
		if line.Title == "" || line.Name == "" {
			continue
		}
		if line.Shares, err = parse(cells[3]); err != nil {
			return nil, err
		}
		if line.Related, err = parse(cells[6]); err != nil {
			return nil, err
		}
		rows = append(rows, line)
	}
	if len(rows) == 0 {
		return nil, ErrNoInsiderReport
	}
	return rows, nil
}

// InsiderHistoryPage reads one company's report of a month.
func (o *Official) InsiderHistoryPage(ctx context.Context, symbol string, year int, month time.Month) ([]byte, error) {
	form := url.Values{"encodeURIComponent": {"1"}, "step": {"1"}, "firstin": {"1"}, "off": {"1"}, "queryName": {"co_id"},
		"inpuType": {"co_id"}, "TYPEK": {"all"}, "isnew": {"false"}, "co_id": {symbol},
		"year": {strconv.Itoa(year - 1911)}, "month": {fmt.Sprintf("%02d", int(month))}}
	return o.mopsPost(ctx, InsiderHistoryURL, form)
}

// mopsPost asks MOPS for a page within the exchange's request budget.
func (o *Official) mopsPost(ctx context.Context, address string, form url.Values) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", address, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("公開資訊觀測站連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("公開資訊觀測站 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 4<<20))
}
