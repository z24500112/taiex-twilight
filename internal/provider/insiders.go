package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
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
