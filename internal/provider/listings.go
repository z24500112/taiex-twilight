package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"golang.org/x/net/html"
	"golang.org/x/text/encoding/traditionalchinese"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"twstock/internal/store"
	"unicode/utf8"
)

type Listing struct {
	Symbol string `json:"symbol"`
	Name   string `json:"name"`
	Market string `json:"market"`
	Kind   string `json:"kind"`
	Date   string `json:"date"`
	URL    string `json:"url"`
	ISIN   string `json:"isin,omitempty"`
}
type ListingEnd struct {
	Symbol string `json:"symbol"`
	Market string `json:"market"`
	Date   string `json:"date"`
	Reason string `json:"reason"`
	URL    string `json:"url"`
}
type ListingSnapshot struct {
	Date     string       `json:"as_of"`
	Listings []Listing    `json:"listings"`
	Ends     []ListingEnd `json:"ends"`
	Sources  []string     `json:"sources"`
}

var listingSymbol = regexp.MustCompile(`^[0-9]{4}$|^00[0-9]{2,4}[A-Z]?$`)
var listingISIN = regexp.MustCompile(`^[A-Z]{2}[A-Z0-9]{9}[0-9]$`)
var lifecycleDate = regexp.MustCompile(`(\d{3,4})[年/.-](\d{1,2})[月/.-](\d{1,2})`)

func ListingDate(s string) string {
	m := lifecycleDate.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	y, _ := strconv.Atoi(m[1])
	mo, _ := strconv.Atoi(m[2])
	d, _ := strconv.Atoi(m[3])
	if y < 1911 {
		y += 1911
	}
	result := fmt.Sprintf("%04d-%02d-%02d", y, mo, d)
	if _, e := time.Parse("2006-01-02", result); e != nil {
		return ""
	}
	return result
}
func (o *Official) listingBody(ctx context.Context, u string) ([]byte, error) {
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, u)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, e := http.NewRequestWithContext(ctx, "GET", u, nil)
	if e != nil {
		return nil, e
	}
	req.Header.Set("User-Agent", "TWStock-ListingAudit/1.0")
	r, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("掛牌來源 %s: %w", u, e)
	}
	defer r.Body.Close()
	if r.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(r.Header.Get("Retry-After"))
	}
	if r.StatusCode != 200 {
		return nil, fmt.Errorf("掛牌來源 %s HTTP %d", u, r.StatusCode)
	}
	b, e := io.ReadAll(io.LimitReader(r.Body, 32<<20+1))
	if len(b) > 32<<20 {
		return nil, fmt.Errorf("掛牌來源過大")
	}
	return b, e
}

// ParseISIN uses section AND CFI, not numeric code alone (which includes warrants).
func ParseISIN(b []byte, market, u, day string) ([]Listing, error) {
	if !utf8.Valid(b) {
		var e error
		b, e = traditionalchinese.Big5.NewDecoder().Bytes(b)
		if e != nil {
			return nil, e
		}
	}
	updated := regexp.MustCompile(`最近更新日期[：:]\s*(\d{4}/\d{2}/\d{2})`).FindSubmatch(b)
	if len(updated) != 2 || ListingDate(string(updated[1])) != day {
		return nil, fmt.Errorf("%s ISIN 更新日期不是 %s", market, day)
	}
	z := html.NewTokenizer(bytes.NewReader(b))
	section := ""
	var cells []string
	var cell strings.Builder
	inside := false
	out := []Listing{}
	for {
		tt := z.Next()
		if tt == html.ErrorToken {
			if z.Err() != io.EOF {
				return nil, z.Err()
			}
			break
		}
		t := z.Token()
		switch tt {
		case html.StartTagToken:
			if t.Data == "tr" {
				cells = nil
			}
			if t.Data == "td" || t.Data == "th" {
				inside = true
				cell.Reset()
			}
		case html.TextToken:
			if inside {
				cell.WriteString(t.Data)
			}
		case html.EndTagToken:
			if t.Data == "td" || t.Data == "th" {
				cells = append(cells, strings.TrimSpace(cell.String()))
				inside = false
			}
			if t.Data == "tr" {
				if len(cells) == 1 {
					section = cells[0]
				}
				if len(cells) < 6 {
					continue
				}
				parts := strings.Fields(cells[0])
				if len(parts) < 2 {
					continue
				}
				symbol := parts[0]
				kind := "stock"
				if section == "ETF" {
					kind = "etf"
				} else if !strings.HasPrefix(cells[5], "ES") || len(symbol) != 4 {
					continue
				}
				if !listingSymbol.MatchString(symbol) {
					continue
				}
				date := ListingDate(cells[2])
				if date == "" {
					return nil, fmt.Errorf("%s 掛牌日期缺失", symbol)
				}
				isin := cells[1]
				if !listingISIN.MatchString(isin) {
					isin = ""
				}
				out = append(out, Listing{Symbol: symbol, Name: strings.Join(parts[1:], " "), Market: market,
					Kind: kind, Date: date, URL: u, ISIN: isin})
			}
		}
	}
	min := 300
	if market == "twse" {
		min = 900
	}
	if market == "tpex" {
		min = 700
	}
	if len(out) < min {
		return nil, fmt.Errorf("%s 名單不完整: %d", market, len(out))
	}
	return out, nil
}

type listingTable struct {
	Fields []string `json:"fields"`
	Data   [][]any  `json:"data"`
	Total  int      `json:"totalCount"`
}
type listingFeed struct {
	Stat   string         `json:"stat"`
	Data   [][]any        `json:"data"`
	Tables []listingTable `json:"tables"`
}

func feedRows(b []byte) ([][]any, error) {
	var f listingFeed
	if e := json.Unmarshal(b, &f); e != nil {
		return nil, e
	}
	if f.Stat != "ok" {
		return nil, fmt.Errorf("官方公告狀態不符: %s", f.Stat)
	}
	if len(f.Tables) > 0 {
		t := f.Tables[0]
		if t.Total > len(t.Data) {
			return nil, fmt.Errorf("官方公告未完整分頁")
		}
		return t.Data, nil
	}
	if f.Data == nil {
		return nil, fmt.Errorf("官方公告缺少資料表")
	}
	return f.Data, nil
}
func textCell(r []any, i int) string {
	if i >= len(r) {
		return ""
	}
	return fmt.Sprint(r[i])
}

// Only explicit security termination dates qualify. Capital changes and transfer
// notices are not corporate exits; a missing roster entry alone proves nothing.
func ParseListingEnd(title, market, u string) (ListingEnd, bool) {
	if regexp.MustCompile(`舊股票|換發|減資|面額|轉上市|轉上櫃|轉興櫃|證券商代號|認購|認售|公司債|公債`).MatchString(title) {
		return ListingEnd{}, false
	}
	if !regexp.MustCompile(`終止(上市|上櫃|櫃檯買賣)|終止與.*興櫃`).MatchString(title) {
		return ListingEnd{}, false
	}
	c := regexp.MustCompile(`(?:股票|公司|證券)?代[號碼][：:]\s*([0-9]{4,6}[A-Z]?)(?:[^0-9A-Z]|$)`).FindStringSubmatch(title)
	if c == nil || !listingSymbol.MatchString(c[1]) {
		return ListingEnd{}, false
	}
	// Normalize official shorthand such as 本（115）年12月21日.
	normalized := regexp.MustCompile(`本[（(](\d{3})[）)]年`).ReplaceAllString(title, `${1}年`)
	m := regexp.MustCompile(`(?:自|訂於)\s*(\d{3,4}年\d{1,2}月\d{1,2}日)(?:起)?[，,\s]*終止`).FindStringSubmatch(normalized)
	if m == nil {
		m = regexp.MustCompile(`終止(?:上市|上櫃|櫃檯買賣)(?:日期|日)[：:]\s*(\d{3,4}年\d{1,2}月\d{1,2}日)`).FindStringSubmatch(normalized)
	}
	if m == nil {
		return ListingEnd{}, false
	}
	date := ListingDate(m[1])
	if date == "" {
		return ListingEnd{}, false
	}
	if strings.Contains(title, "興櫃") {
		market = "emerging"
	}
	return ListingEnd{c[1], market, date, title, u}, true
}
func (o *Official) ListingSnapshot(ctx context.Context, day string) (ListingSnapshot, error) {
	out := ListingSnapshot{Date: day}
	get := func(u string) ([]byte, error) {
		b, e := o.listingBody(ctx, u)
		if e == nil {
			out.Sources = append(out.Sources, u)
		}
		return b, e
	}
	for _, f := range []struct{ market, mode string }{{"twse", "2"}, {"tpex", "4"}, {"emerging", "5"}} {
		u := "https://isin.twse.com.tw/isin/C_public.jsp?strMode=" + f.mode
		b, e := get(u)
		if e != nil {
			return out, e
		}
		rs, e := ParseISIN(b, f.market, u, day)
		if e != nil {
			return out, e
		}
		out.Listings = append(out.Listings, rs...)
	}
	u := "https://info.tpex.org.tw/api/etf?lang=zh-tw"
	b, e := get(u)
	if e != nil {
		return out, e
	}
	var etfs struct {
		Suggestions []string `json:"suggestions"`
	}
	if e = json.Unmarshal(b, &etfs); e != nil {
		return out, e
	}
	if len(etfs.Suggestions) < 70 {
		return out, fmt.Errorf("櫃買 ETF 名單不完整")
	}
	codes := map[string]bool{}
	for _, s := range etfs.Suggestions {
		p := strings.Fields(s)
		if len(p) > 0 {
			codes[p[0]] = true
		}
	}
	filtered := []Listing{}
	matched := map[string]bool{}
	for _, r := range out.Listings {
		if r.Market == "tpex" && r.Kind == "etf" {
			if !codes[r.Symbol] {
				continue
			}
			matched[r.Symbol] = true
		}
		filtered = append(filtered, r)
	}
	if len(matched) != len(codes) {
		return out, fmt.Errorf("櫃買 ETF 與 ISIN 名單不一致")
	}
	out.Listings = filtered
	u = "https://openapi.twse.com.tw/v1/company/suspendListingCsvAndHtml"
	b, e = get(u)
	if e != nil {
		return out, e
	}
	var ends []struct{ Code, DelistingDate string }
	if e = json.Unmarshal(b, &ends); e != nil {
		return out, e
	}
	if len(ends) == 0 {
		return out, fmt.Errorf("終止上市名單為空")
	}
	for _, r := range ends {
		d := ListingDate(r.DelistingDate)
		if d != "" && listingSymbol.MatchString(r.Code) {
			out.Ends = append(out.Ends, ListingEnd{r.Code, "twse", d, "官方終止上市公司名單", u})
		}
	}
	date, _ := time.Parse("2006-01-02", day)
	for year := date.Year() - 1; year <= date.Year(); year++ {
		u = fmt.Sprintf("https://www.tpex.org.tw/www/zh-tw/company/deListed?date=%d&response=json", year)
		b, e = get(u)
		if e != nil {
			return out, e
		}
		rs, e := feedRows(b)
		if e != nil {
			return out, e
		}
		for _, r := range rs {
			d := ListingDate(textCell(r, 2))
			if d != "" {
				out.Ends = append(out.Ends, ListingEnd{textCell(r, 0), "tpex", d, textCell(r, 3), u})
			}
		}
	}
	// A year of announcements covers ETF and emerging terminations and future dates.
	from := date.AddDate(-1, 0, 0)
	for _, market := range []string{"twse", "tpex"} {
		if market == "twse" {
			u = "https://www.twse.com.tw/rwd/zh/announcement/announcement?startDate=" + from.Format("20060102") + "&endDate=" + date.Format("20060102") + "&keyword=" + url.QueryEscape("終止") + "&response=json"
		} else {
			u = "https://www.tpex.org.tw/www/zh-tw/bulletin/announcement?startDate=" + from.Format("2006/01/02") + "&endDate=" + date.Format("2006/01/02") + "&cate=all&txtKeyword=" + url.QueryEscape("終止")
		}
		b, e = get(u)
		if e != nil {
			return out, e
		}
		rs, e := feedRows(b)
		if e != nil {
			return out, e
		}
		for _, r := range rs {
			title := textCell(r, 3)
			if end, ok := ParseListingEnd(title, market, u); ok {
				out.Ends = append(out.Ends, end)
				continue
			}
			// Some subjects are truncated or keep the effective date in the body.
			if !strings.Contains(title, "終止") && !strings.HasSuffix(title, "...") {
				continue
			}
			if !regexp.MustCompile(`股票|有價證券|ETF|基金`).MatchString(title) || regexp.MustCompile(`舊股票|換發|減資|面額|認購|認售|公司債|公債|證券商代號|轉上市|轉上櫃`).MatchString(title) {
				continue
			}
			detailURL := ""
			if market == "twse" {
				detailURL = "https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id=" + url.QueryEscape(textCell(r, 4)) + "&response=json"
			} else {
				link, err := url.Parse(textCell(r, 4))
				if err != nil {
					return out, err
				}
				detailURL = "https://www.tpex.org.tw/www/zh-tw/bulletin/annDetail?" + link.RawQuery
			}
			detail, err := get(detailURL)
			if err != nil {
				return out, err
			}
			var subject, content string
			if market == "twse" {
				records, err := feedRows(detail)
				if err != nil {
					return out, err
				}
				if len(records) == 0 {
					return out, fmt.Errorf("官方公告內文為空")
				}
				subject = textCell(records[0], 3)
				content = textCell(records[0], 5)
			} else {
				var f struct {
					Stat string `json:"stat"`
					Data struct {
						Subject string `json:"subject"`
						Content string `json:"content"`
					} `json:"data"`
				}
				if err = json.Unmarshal(detail, &f); err != nil {
					return out, err
				}
				if f.Stat != "ok" || f.Data.Subject == "" {
					return out, fmt.Errorf("官方公告內文不完整")
				}
				subject = f.Data.Subject
				content = regexp.MustCompile(`<[^>]*>`).ReplaceAllString(f.Data.Content, " ")
			}
			if end, ok := ParseListingEnd(subject, market, detailURL); ok {
				out.Ends = append(out.Ends, end)
			} else if end, ok := ParseListingEnd(subject+" "+content, market, detailURL); ok {
				out.Ends = append(out.Ends, end)
			}
		}
	}
	return out, nil
}
