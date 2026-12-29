package provider

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// TWSELendingURL is 證交所歷史借券成交明細: every securities lending trade,
// listed and OTC stocks alike, of a range of days.
const TWSELendingURL = "https://www.twse.com.tw/SBL/t13sa710"

// LendingDay is a day's lending trades: how many, their lots, and the lots of
// each security.
type LendingDay struct {
	Trades   int
	Lots     int64
	BySymbol map[string]int64
}

// Lending reads the trades from one day to another, by date.
func (o *Official) Lending(ctx context.Context, from, to time.Time) (map[string]LendingDay, error) {
	body, err := o.get(ctx, TWSELendingURL+"?startDate="+from.Format("20060102")+"&endDate="+to.Format("20060102")+"&response=json")
	if err != nil {
		return nil, err
	}
	return ParseLending(body, from, to)
}

var lendingTotals = regexp.MustCompile(`^成交總(筆數|張數)：([\d,]+)(筆|張)$`)

// ParseLending checks the trades against the answer's own totals, so that one
// cut short is not taken for a day without some of them.
func ParseLending(body map[string]any, from, to time.Time) (map[string]LendingDay, error) {
	stat := S(body, "stat")
	if strings.Contains(stat, "沒有符合條件") {
		return map[string]LendingDay{}, nil
	}
	if !strings.EqualFold(stat, "ok") {
		return nil, fmt.Errorf("借券成交明細：%s", stat)
	}
	column := map[string]int{}
	fields, _ := body["fields"].([]any)
	for i, f := range fields {
		column[strings.TrimSpace(fmt.Sprint(f))] = i
	}
	day, okDay := column["成交日期"]
	name, okName := column["證券代號名稱"]
	volume, okVolume := column["成交數量(交易單位)"]
	if !okDay || !okName || !okVolume {
		return nil, fmt.Errorf("借券成交明細欄位不符")
	}
	data, _ := body["data"].([]any)
	out, trades, lots := map[string]LendingDay{}, int64(0), int64(0)
	for _, r := range data {
		row, _ := r.([]any)
		if len(row) != len(fields) {
			return nil, fmt.Errorf("借券成交明細有殘缺的一列")
		}
		var y, m, d int
		if n, err := fmt.Sscanf(fmt.Sprint(row[day]), "%d年%d月%d日", &y, &m, &d); err != nil || n != 3 {
			return nil, fmt.Errorf("借券成交日期無效：%v", row[day])
		}
		date := time.Date(y+1911, time.Month(m), d, 0, 0, 0, 0, time.UTC)
		if date.Before(from) || date.After(to) {
			return nil, fmt.Errorf("借券成交日期超出查詢範圍：%v", row[day])
		}
		code, _, _ := strings.Cut(strings.TrimSpace(fmt.Sprint(row[name])), " ")
		count, err := shareCount(row[volume])
		if err != nil || code == "" {
			return nil, fmt.Errorf("借券成交明細無效：%v %v", row[name], row[volume])
		}
		key := date.Format(time.DateOnly)
		v := out[key]
		if v.BySymbol == nil {
			v.BySymbol = map[string]int64{}
		}
		v.Trades, v.Lots = v.Trades+1, v.Lots+count
		v.BySymbol[code] += count
		out[key] = v
		trades, lots = trades+1, lots+count
	}
	stated := map[string]int64{}
	notes, _ := body["notes"].([]any)
	for _, n := range notes {
		if m := lendingTotals.FindStringSubmatch(strings.TrimSpace(fmt.Sprint(n))); m != nil {
			v, _ := strconv.ParseInt(strings.ReplaceAll(m[2], ",", ""), 10, 64)
			stated[m[1]] = v
		}
	}
	if len(stated) != 2 || stated["筆數"] != trades || stated["張數"] != lots {
		return nil, fmt.Errorf("借券成交明細不完整：讀到 %d 筆 %d 張，合計 %d 筆 %d 張", trades, lots, stated["筆數"], stated["張數"])
	}
	return out, nil
}
