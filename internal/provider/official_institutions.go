package provider

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// InstitutionFlow is one security's institutional buying and selling on a
// day, in shares, as the exchange's daily report gives it: the foreign
// investors with the foreign dealers, the investment trusts, and the dealers
// (their own trading and hedging).
type InstitutionFlow struct {
	ForeignBuy, ForeignSell int64
	TrustBuy, TrustSell     int64
	DealerBuy, DealerSell   int64
}

// The exchanges list only the securities the institutions traded: neither
// report has a row of zeros, so a security they leave out had none.
const (
	TWSEInstitutionsURL = "https://www.twse.com.tw/rwd/zh/fund/T86"
	// The older TPEx address answers for every day from 2014-12-01 (the
	// newer one leaves days out, 2018-01-02 among them) in the two layouts
	// below.
	TPExInstitutionsURL = "https://www.tpex.org.tw/web/stock/3insti/daily_trade/3itrade_hedge_result.php"
)

// TPExInstitutionsFirst is the first day of the TPEx report; before it the
// OTC stocks cannot be checked.
const TPExInstitutionsFirst = "2014-12-01"

// Institutions reads an exchange's report of a day ("twse" or "tpex"). A
// day without a report, or with an empty one, is ok=false: there is nothing
// to check against, which is not the same as no trading.
func (o *Official) Institutions(ctx context.Context, market string, day time.Time) (map[string]InstitutionFlow, bool, error) {
	switch market {
	case "twse":
		body, err := o.get(ctx, TWSEInstitutionsURL+"?date="+day.Format("20060102")+"&selectType=ALLBUT0999&response=json")
		if err != nil {
			return nil, false, err
		}
		return ParseTWSEInstitutions(body, day)
	case "tpex":
		if day.Format(time.DateOnly) < TPExInstitutionsFirst {
			return nil, false, nil
		}
		roc := fmt.Sprintf("%d/%s", day.Year()-1911, day.Format("01/02"))
		body, err := o.get(ctx, TPExInstitutionsURL+"?l=zh-tw&o=json&se=EW&t=D&d="+roc)
		if err != nil {
			return nil, false, err
		}
		return ParseTPExInstitutions(body, day)
	}
	return nil, false, fmt.Errorf("法人日報僅支援上市與上櫃")
}

func shareCount(v any) (int64, error) {
	s := strings.ReplaceAll(strings.TrimSpace(fmt.Sprint(v)), ",", "")
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("股數無效：%v", v)
	}
	return n, nil
}

// ParseTWSEInstitutions reads the T86 report. Its columns are found by name:
// until 2014-11 the dealers are one pair of columns, then their own trading
// and hedging; from 2017-12-18 the foreign dealers have columns of their own.
func ParseTWSEInstitutions(body map[string]any, day time.Time) (map[string]InstitutionFlow, bool, error) {
	stat := S(body, "stat")
	if strings.Contains(stat, "沒有符合條件") {
		return nil, false, nil
	}
	if !strings.EqualFold(stat, "ok") {
		return nil, false, fmt.Errorf("證交所法人日報：%s", stat)
	}
	if S(body, "date") != day.Format("20060102") {
		return nil, false, fmt.Errorf("證交所法人日報日期不符：%s", S(body, "date"))
	}
	fields, _ := body["fields"].([]any)
	data, _ := body["data"].([]any)
	column := map[string]int{}
	for i, f := range fields {
		column[strings.TrimSpace(fmt.Sprint(f))] = i
	}
	pick := func(names ...string) ([]int, bool) {
		out := []int{}
		for _, n := range names {
			i, ok := column[n]
			if !ok {
				return nil, false
			}
			out = append(out, i)
		}
		return out, true
	}
	code, okCode := column["證券代號"]
	trust, okTrust := pick("投信買進股數", "投信賣出股數")
	foreign, okForeign := pick("外陸資買進股數(不含外資自營商)", "外資自營商買進股數", "外陸資賣出股數(不含外資自營商)", "外資自營商賣出股數")
	if !okForeign {
		var f []int
		if f, okForeign = pick("外資買進股數", "外資賣出股數"); okForeign {
			foreign = []int{f[0], -1, f[1], -1}
		}
	}
	dealer, okDealer := pick("自營商買進股數(自行買賣)", "自營商買進股數(避險)", "自營商賣出股數(自行買賣)", "自營商賣出股數(避險)")
	if !okDealer {
		var d []int
		if d, okDealer = pick("自營商買進股數", "自營商賣出股數"); okDealer {
			dealer = []int{d[0], -1, d[1], -1}
		}
	}
	if !okCode || !okTrust || !okForeign || !okDealer {
		return nil, false, fmt.Errorf("證交所法人日報欄位不符：%v", fields)
	}
	if len(data) == 0 {
		return nil, false, nil
	}
	out := make(map[string]InstitutionFlow, len(data))
	for _, raw := range data {
		cells, _ := raw.([]any)
		if len(cells) != len(fields) {
			return nil, false, fmt.Errorf("證交所法人日報資料列不完整")
		}
		value := func(i int) (int64, error) {
			if i < 0 {
				return 0, nil
			}
			return shareCount(cells[i])
		}
		var flow InstitutionFlow
		var err error
		sum := func(dst *int64, a, b int) {
			if err != nil {
				return
			}
			var x, y int64
			if x, err = value(a); err == nil {
				if y, err = value(b); err == nil {
					*dst = x + y
				}
			}
		}
		sum(&flow.ForeignBuy, foreign[0], foreign[1])
		sum(&flow.ForeignSell, foreign[2], foreign[3])
		sum(&flow.TrustBuy, trust[0], -1)
		sum(&flow.TrustSell, trust[1], -1)
		sum(&flow.DealerBuy, dealer[0], dealer[1])
		sum(&flow.DealerSell, dealer[2], dealer[3])
		symbol := strings.TrimSpace(fmt.Sprint(cells[code]))
		if err != nil {
			return nil, false, fmt.Errorf("證交所法人日報 %s %v", symbol, err)
		}
		out[symbol] = flow
	}
	return out, true, nil
}

// tpexLayouts are the report's columns: until 2019 sixteen (the foreign
// investors' one pair, the dealers' own trading and hedging), then
// twenty-four (the foreign dealers apart, with totals). Indexes of foreign
// buy/sell, trust buy/sell, and the dealers' buy/sell pairs to add.
var tpexLayouts = map[int]struct {
	check                  map[int]string
	foreign, trust, dealer [2]int
	dealerHedge            [2]int
}{
	16: {check: map[int]string{0: "代號", 2: "外資及陸資買股數", 5: "投信買進股數", 9: "自營商(自行買賣)買股數", 12: "自營商(避險)買股數"},
		foreign: [2]int{2, 3}, trust: [2]int{5, 6}, dealer: [2]int{9, 10}, dealerHedge: [2]int{12, 13}},
	24: {check: map[int]string{0: "代號", 2: "買進股數", 23: "三大法人買賣超股數合計"},
		foreign: [2]int{8, 9}, trust: [2]int{11, 12}, dealer: [2]int{20, 21}, dealerHedge: [2]int{-1, -1}},
}

// ParseTPExInstitutions reads the TPEx report, whose table carries its date
// in the ROC calendar.
func ParseTPExInstitutions(body map[string]any, day time.Time) (map[string]InstitutionFlow, bool, error) {
	if stat := S(body, "stat"); stat != "" && !strings.EqualFold(stat, "ok") {
		return nil, false, fmt.Errorf("櫃買法人日報：%s", stat)
	}
	roc := fmt.Sprintf("%d/%s", day.Year()-1911, day.Format("01/02"))
	tables, _ := body["tables"].([]any)
	for _, t := range tables {
		table, _ := t.(map[string]any)
		fields, _ := table["fields"].([]any)
		if len(fields) == 0 {
			continue
		}
		if S(table, "date") != roc {
			return nil, false, fmt.Errorf("櫃買法人日報日期不符：%s", S(table, "date"))
		}
		layout, ok := tpexLayouts[len(fields)]
		if ok {
			for i, want := range layout.check {
				if strings.TrimSpace(fmt.Sprint(fields[i])) != want {
					ok = false
				}
			}
		}
		if !ok {
			return nil, false, fmt.Errorf("櫃買法人日報欄位不符：%v", fields)
		}
		data, _ := table["data"].([]any)
		if len(data) == 0 {
			return nil, false, nil
		}
		out := make(map[string]InstitutionFlow, len(data))
		for _, raw := range data {
			cells, _ := raw.([]any)
			if len(cells) != len(fields) {
				return nil, false, fmt.Errorf("櫃買法人日報資料列不完整")
			}
			var err error
			get := func(i int) int64 {
				if i < 0 || err != nil {
					return 0
				}
				var n int64
				n, err = shareCount(cells[i])
				return n
			}
			flow := InstitutionFlow{
				ForeignBuy: get(layout.foreign[0]), ForeignSell: get(layout.foreign[1]),
				TrustBuy: get(layout.trust[0]), TrustSell: get(layout.trust[1]),
				DealerBuy:  get(layout.dealer[0]) + get(layout.dealerHedge[0]),
				DealerSell: get(layout.dealer[1]) + get(layout.dealerHedge[1]),
			}
			symbol := strings.TrimSpace(fmt.Sprint(cells[0]))
			if err != nil {
				return nil, false, fmt.Errorf("櫃買法人日報 %s %v", symbol, err)
			}
			out[symbol] = flow
		}
		return out, true, nil
	}
	return nil, false, nil
}
