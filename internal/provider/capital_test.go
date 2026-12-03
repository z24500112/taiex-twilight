package provider

import "testing"

func TestPaidCapitalFields(t *testing.T) {
	for market, body := range map[string]string{
		"twse":     `[{"出表日期":"1151118","公司代號":"1101","實收資本額":"1,000,000,001"}]`,
		"tpex":     `[{"Date":"1151118","SecuritiesCompanyCode":"1101","Paidin.Capital.NTDollars":"1000000001"}]`,
		"emerging": `[{"Date":"20261118","SecuritiesCompanyCode":"1101","Paidin.Capital.NTDollars":"1000000001"}]`,
	} {
		rows, err := parseCapital([]byte(body), market)
		if err != nil || len(rows) != 1 || rows[0] != (CapitalRow{"1101", "2026-11-18", 1000000001}) {
			t.Fatal(market, rows, err)
		}
	}
	for _, body := range []string{`[]`, `[{"出表日期":"1151118","公司代號":"1101","已發行股數":"1000"}]`, `[{"出表日期":"1150231","公司代號":"1101","實收資本額":"50"}]`} {
		if _, err := parseCapital([]byte(body), "twse"); err == nil {
			t.Fatal(body)
		}
	}
}
