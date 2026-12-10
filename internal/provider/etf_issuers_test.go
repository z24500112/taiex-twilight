package provider

import (
	"os"
	"testing"
)

// 元大's portfolio of 0050 announced on 2026-09-30 holds the close of
// 2026-09-29: 3665 4,108,296 shares (0.41%); the TX futures are not stocks.
func TestParseYuantaPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/yuanta-pcf-0050-20260930.json")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseYuantaPortfolio(body, "0050")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-29" || p.Fund != "元大台灣卓越50證券投資信託基金" || p.NAV != 2460073629004 || len(p.Shares) != 50 ||
		p.Shares["3665"] != 4108296 || p.Shares["2330"] != 561122841 || p.Shares["TX"] != 0 {
		t.Fatal(p.TradeDate, p.Fund, p.NAV, len(p.Shares), p.Shares["3665"], p.Shares["2330"])
	}
	if _, err = ParseYuantaPortfolio(body, "0056"); err == nil {
		t.Fatal("another ETF's portfolio accepted")
	}
	if p, err = ParseYuantaPortfolio([]byte(`{"PCF":null,"FundWeights":null}`), "0050"); err != nil || p != nil {
		t.Fatal("no portfolio", p, err)
	}
	if _, err = ParseYuantaPortfolio([]byte(`<html>`), "0050"); err == nil {
		t.Fatal("a page accepted")
	}
}
