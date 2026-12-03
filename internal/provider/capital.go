package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

type CapitalRow struct {
	Symbol string
	Date   string
	Amount int64
}

var capitalFeeds = map[string]string{
	"twse":     "https://openapi.twse.com.tw/v1/opendata/t187ap03_L",
	"tpex":     "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O",
	"emerging": "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_R",
}

func (o *Official) PaidCapital(ctx context.Context, market string) ([]CapitalRow, error) {
	body, err := o.listingBody(ctx, capitalFeeds[market])
	if err != nil {
		return nil, err
	}
	return parseCapital(body, market)
}

func parseCapital(body []byte, market string) ([]CapitalRow, error) {
	var records []map[string]string
	if err := json.Unmarshal(body, &records); err != nil {
		return nil, err
	}
	dateKey, symbolKey, amountKey := "Date", "SecuritiesCompanyCode", "Paidin.Capital.NTDollars"
	if market == "twse" {
		dateKey, symbolKey, amountKey = "出表日期", "公司代號", "實收資本額"
	}
	rows := make([]CapitalRow, 0, len(records))
	for _, record := range records {
		key := strings.TrimSpace(record[dateKey])
		if len(key) == 7 {
			year, err := strconv.Atoi(key[:3])
			if err != nil {
				return nil, err
			}
			key = strconv.Itoa(year+1911) + key[3:]
		}
		day, err := time.Parse("20060102", key)
		if err != nil {
			return nil, fmt.Errorf("股本出表日期 %q 無效", key)
		}
		symbol := strings.TrimSpace(record[symbolKey])
		if symbol == "" {
			return nil, fmt.Errorf("股本資料缺公司代號")
		}
		raw, ok := record[amountKey]
		if !ok {
			return nil, fmt.Errorf("缺少股本欄位 %s", amountKey)
		}
		raw = strings.ReplaceAll(strings.TrimSpace(raw), ",", "")
		if raw == "" || raw == "-" || raw == "0" {
			continue
		}
		amount, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || amount <= 0 {
			return nil, fmt.Errorf("%s 股本格式無效", symbol)
		}
		rows = append(rows, CapitalRow{symbol, day.Format("2006-01-02"), amount})
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("官方股本清單為空")
	}
	return rows, nil
}
