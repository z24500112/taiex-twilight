package provider

import (
	"errors"
	"reflect"
	"testing"
)

func TestCompanyProfiles(t *testing.T) {
	want := CompanyProfile{Symbol: "9901", Date: "2026-12-21", Name: "示範股份有限公司", FoundedOn: "1987-02-21", ListedOn: "1994-09-05",
		ParValue: "新台幣 10元", IssuedShares: 25932364970, Details: map[string]string{"chairman": "王一", "website": "https://example.test"}}
	for market, body := range map[string]string{
		"twse": `[{"出表日期":"1151221","公司代號":"9901","公司名稱":"示範股份有限公司","外國企業註冊地國":"－ ","董事長":"王一","網址":"https://example.test",
			"成立日期":"19870221","上市日期":"19940905","普通股每股面額":"新台幣                 10.0000元","實收資本額":"259323649700","私募股數":"0","已發行普通股數或TDR原股發行股數":"25,932,364,970"}]`,
		"emerging": `[{"Date":"1151221","SecuritiesCompanyCode":"9901","CompanyName":"示範股份有限公司","Chairman":"王一","WebAddress":"https://example.test",
			"DateOfIncorporation":"19870221","DateOfListing":"19940905","ParValueOfCommonStock":"新台幣 10.0000元","Paidin.Capital.NTDollars":"259323649700","IssueShares":"25932364970"}]`,
	} {
		rows, err := parseProfiles([]byte(body), market)
		want.Market = market
		if err != nil || len(rows) != 1 || !reflect.DeepEqual(rows[0], want) {
			t.Fatal(market, rows, err)
		}
	}
	for raw, par := range map[string]string{"新台幣                 2.5000元": "新台幣 2.5元", "無面額": "無面額", "美金0.0050元": "美金0.005元", "不適用": "", "HKD 0.1": "HKD 0.1", "新台幣 10元": "新台幣 10元"} {
		if got := profileParValue(raw); got != par {
			t.Errorf("%q: %q, want %q", raw, got, par)
		}
	}
	for _, body := range []string{`[]`, `[{"公司代號":"9901","公司名稱":"示範"}]`} {
		if _, err := parseProfiles([]byte(body), "twse"); err == nil {
			t.Error(body)
		}
	}
}

func TestCompanyBusiness(t *testing.T) {
	page := func(cell string) []byte {
		return []byte(`<table><tr><th class='dColor nowrap'>主要經營業務</th> <td colspan=5 class='lColor'>` + cell + `</td><tr><th>公司成立日期</th></table>`)
	}
	for cell, want := range map[string]string{
		"甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸<BR>以及其他裝置。<BR>第二項業務": "甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸甲乙丙丁戊己庚辛壬癸以及其他裝置。\n第二項業務",
		"遊戲代理發行<BR>遊戲聯運平台": "遊戲代理發行\n遊戲聯運平台",
		"研發&amp;設計":        "研發&設計",
	} {
		if got, err := ParseCompanyBusiness(page(cell)); err != nil || got != want {
			t.Errorf("%q, want %q (%v)", got, want, err)
		}
	}
	if _, err := ParseCompanyBusiness([]byte("<center>查無所需資料！</center>")); !errors.Is(err, ErrNoCompanyPage) {
		t.Error(err)
	}
	if _, err := ParseCompanyBusiness([]byte("<html></html>")); err == nil || errors.Is(err, ErrNoCompanyPage) {
		t.Error(err)
	}
}
