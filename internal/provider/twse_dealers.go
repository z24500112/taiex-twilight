package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// TWSEDealerSummaryURL is the exchange's daily 自營商買賣超彙總表: each
// listed security's dealer buying and selling in shares, from 2004-12-17.
// Until 2012-04 its rows are the dealers' totals (self-dealing and hedging),
// as the institutional history that starts on 2012-05-02.
const TWSEDealerSummaryURL = "https://www.twse.com.tw/rwd/zh/fund/TWT43U"

// DealerTrade is one security's dealer buying and selling on a day.
type DealerTrade struct {
	Symbol    string
	Buy, Sell int64
}

// TWSEDealerSummary reads the table of a day.
func (o *Official) TWSEDealerSummary(ctx context.Context, day time.Time) ([]byte, error) {
	return o.issuerGet(ctx, TWSEDealerSummaryURL+"?date="+day.Format("20060102")+"&response=json")
}

// ParseTWSEDealerSummary reads a day's table. A day without one (no
// trading) is nil without an error; a table of another day is an error.
func ParseTWSEDealerSummary(body []byte, day time.Time) ([]DealerTrade, error) {
	var page struct {
		Stat   string     `json:"stat"`
		Date   string     `json:"date"`
		Fields []string   `json:"fields"`
		Data   [][]string `json:"data"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		return nil, fmt.Errorf("證交所自營商買賣超彙總表格式不符")
	}
	if page.Stat != "OK" {
		if strings.Contains(page.Stat, "沒有符合條件") {
			return nil, nil
		}
		return nil, fmt.Errorf("證交所自營商買賣超彙總表：%s", page.Stat)
	}
	if page.Date != day.Format("20060102") {
		return nil, fmt.Errorf("證交所自營商買賣超彙總表日期不符：%s", page.Date)
	}
	column := map[string]int{}
	for i, f := range page.Fields {
		column[strings.TrimSpace(f)] = i
	}
	code, okCode := column["證券代號"]
	buy, okBuy := column["買進股數"]
	sell, okSell := column["賣出股數"]
	if !okCode || !okBuy || !okSell {
		return nil, fmt.Errorf("證交所自營商買賣超彙總表欄位不符：%v", page.Fields)
	}
	shares := func(s string) (int64, error) {
		return strconv.ParseInt(strings.ReplaceAll(strings.TrimSpace(s), ",", ""), 10, 64)
	}
	rows := []DealerTrade{}
	for _, r := range page.Data {
		if len(r) <= max(code, buy, sell) {
			continue
		}
		b, err1 := shares(r[buy])
		s, err2 := shares(r[sell])
		if err1 != nil || err2 != nil || b < 0 || s < 0 {
			return nil, fmt.Errorf("證交所自營商買賣超 %s 股數無效", strings.TrimSpace(r[code]))
		}
		rows = append(rows, DealerTrade{Symbol: strings.TrimSpace(r[code]), Buy: b, Sell: s})
	}
	return rows, nil
}
