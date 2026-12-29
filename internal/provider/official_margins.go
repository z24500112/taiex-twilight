package provider

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// The exchanges' daily lists of every security with margin trading: 證交所
// 融資融券彙總（全部） and 櫃買中心融資融券餘額. A stock that is in neither
// could not be bought on margin or sold short that day.
const (
	TWSEMarginsURL = "https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN"
	TPExMarginsURL = "https://www.tpex.org.tw/www/zh-tw/margin/balance"
)

// Margins are the codes of one exchange's list of a day; false on a day
// without one.
func (o *Official) Margins(ctx context.Context, market string, day time.Time) (map[string]bool, bool, error) {
	address, title := TWSEMarginsURL+"?date="+day.Format("20060102")+"&selectType=ALL&response=json", "融資融券彙總"
	if market == "tpex" {
		address, title = TPExMarginsURL+"?date="+day.Format("2006/01/02")+"&response=json", "融資融券餘額"
	} else if market != "twse" {
		return nil, false, fmt.Errorf("融資融券清單僅支援上市與上櫃")
	}
	body, err := o.get(ctx, address)
	if err != nil {
		return nil, false, err
	}
	return ParseMargins(body, title, day)
}

// ParseMargins reads either list from its answer: the table with the title,
// whose own date, where it has one, is the day's.
func ParseMargins(body map[string]any, title string, day time.Time) (map[string]bool, bool, error) {
	stat := S(body, "stat")
	if strings.Contains(stat, "沒有符合條件") {
		return nil, false, nil
	}
	if !strings.EqualFold(stat, "ok") {
		return nil, false, fmt.Errorf("融資融券清單：%s", stat)
	}
	if S(body, "date") != day.Format("20060102") {
		return nil, false, fmt.Errorf("融資融券清單日期不符：%s", S(body, "date"))
	}
	tables, _ := body["tables"].([]any)
	for _, v := range tables {
		table, _ := v.(map[string]any)
		if !strings.Contains(S(table, "title"), title) {
			continue
		}
		fields, _ := table["fields"].([]any)
		data, _ := table["data"].([]any)
		if len(fields) == 0 || strings.TrimSpace(fmt.Sprint(fields[0])) != "代號" {
			return nil, false, fmt.Errorf("融資融券清單欄位不符")
		}
		if len(data) == 0 {
			return nil, false, nil
		}
		if total := I(table, "totalCount"); total != nil && *total != int64(len(data)) {
			return nil, false, fmt.Errorf("融資融券清單不完整：%d／%d", len(data), *total)
		}
		out := make(map[string]bool, len(data))
		for _, r := range data {
			row, _ := r.([]any)
			if len(row) == 0 {
				return nil, false, fmt.Errorf("融資融券清單有空白列")
			}
			if code := strings.TrimSpace(fmt.Sprint(row[0])); code != "" {
				out[code] = true
			}
		}
		return out, true, nil
	}
	return nil, false, fmt.Errorf("融資融券清單缺少彙總表")
}
