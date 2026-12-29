package provider

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// TPExValuationsURL is 櫃買中心's daily list of the OTC stocks' 本益比, 殖利率
// and 股價淨值比.
const TPExValuationsURL = "https://www.tpex.org.tw/www/zh-tw/afterTrading/peQryDate"

// TWSEValuationsURL is 證交所's list of the same figures of the listed stocks.
const TWSEValuationsURL = "https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU_d"

// TWSEValuationCodes are the stocks 證交所's list of a day has.
func (o *Official) TWSEValuationCodes(ctx context.Context, day time.Time) (map[string]bool, error) {
	body, err := o.get(ctx, TWSEValuationsURL+"?date="+day.Format("20060102")+"&selectType=ALL&response=json")
	if err != nil {
		return nil, err
	}
	return ParseTWSEValuationCodes(body, day)
}

// ParseTWSEValuationCodes reads the list's answer, whose own date is the day's.
func ParseTWSEValuationCodes(body map[string]any, day time.Time) (map[string]bool, error) {
	if stat := S(body, "stat"); !strings.EqualFold(stat, "ok") {
		return nil, fmt.Errorf("證交所本益比日報：%s", stat)
	}
	if S(body, "date") != day.Format("20060102") {
		return nil, fmt.Errorf("證交所本益比日報日期不符：%s", S(body, "date"))
	}
	fields, _ := body["fields"].([]any)
	data, _ := body["data"].([]any)
	if len(fields) == 0 || strings.TrimSpace(fmt.Sprint(fields[0])) != "證券代號" || len(data) == 0 {
		return nil, fmt.Errorf("證交所本益比日報欄位不符")
	}
	out := make(map[string]bool, len(data))
	for _, r := range data {
		if row, _ := r.([]any); len(row) == len(fields) {
			out[strings.TrimSpace(fmt.Sprint(row[0]))] = true
		}
	}
	return out, nil
}

// Valuation is a stock's row of the list. PER is 0 where the list says N/A,
// as FinMind has it.
type Valuation struct{ PER, PBR, Yield float64 }

// TPExValuations reads the list of a day; false on a day without one.
func (o *Official) TPExValuations(ctx context.Context, day time.Time) (map[string]Valuation, bool, error) {
	body, err := o.get(ctx, TPExValuationsURL+"?date="+day.Format("2006/01/02")+"&cate=&response=json")
	if err != nil {
		return nil, false, err
	}
	return ParseTPExValuations(body, day)
}

// ParseTPExValuations reads the list's answer, whose own date is the day's.
func ParseTPExValuations(body map[string]any, day time.Time) (map[string]Valuation, bool, error) {
	if stat := S(body, "stat"); !strings.EqualFold(stat, "ok") {
		return nil, false, fmt.Errorf("櫃買中心本益比日報：%s", stat)
	}
	if S(body, "date") != day.Format("20060102") {
		return nil, false, fmt.Errorf("櫃買中心本益比日報日期不符：%s", S(body, "date"))
	}
	tables, _ := body["tables"].([]any)
	if len(tables) == 0 {
		return nil, false, nil
	}
	table, _ := tables[0].(map[string]any)
	data, _ := table["data"].([]any)
	if len(data) == 0 {
		return nil, false, nil
	}
	if total := I(table, "totalCount"); total != nil && *total != int64(len(data)) {
		return nil, false, fmt.Errorf("櫃買中心本益比日報不完整：%d／%d", len(data), *total)
	}
	column := map[string]int{}
	fields, _ := table["fields"].([]any)
	for i, f := range fields {
		column[strings.TrimSpace(fmt.Sprint(f))] = i
	}
	code, a := column["股票代號"]
	per, b := column["本益比"]
	pbr, c := column["股價淨值比"]
	yield, d := column["殖利率(%)"]
	if !a || !b || !c || !d {
		return nil, false, fmt.Errorf("櫃買中心本益比日報欄位不符")
	}
	out := make(map[string]Valuation, len(data))
	for _, r := range data {
		row, _ := r.([]any)
		if len(row) != len(fields) {
			return nil, false, fmt.Errorf("櫃買中心本益比日報有殘缺的一列")
		}
		symbol := strings.TrimSpace(fmt.Sprint(row[code]))
		var v Valuation
		for i, to := range map[int]*float64{per: &v.PER, pbr: &v.PBR, yield: &v.Yield} {
			text := strings.ReplaceAll(strings.TrimSpace(fmt.Sprint(row[i])), ",", "")
			if i == per && strings.EqualFold(text, "N/A") {
				continue
			}
			n, err := strconv.ParseFloat(text, 64)
			if err != nil || symbol == "" {
				return nil, false, fmt.Errorf("櫃買中心本益比日報無效：%s %v", symbol, row[i])
			}
			*to = n
		}
		out[symbol] = v
	}
	return out, true, nil
}
