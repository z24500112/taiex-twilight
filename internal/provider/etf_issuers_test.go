package provider

import (
	"os"
	"testing"
	"time"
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

// 國泰's portfolio of 00878 (fund CN) on 2026-09-30, the day held: 2891
// 922,437,000 shares at 9.65%, as MOPS's quarter-end percentages.
func TestParseCathayPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/cathay-stocks-CN-20260930.json")
	if err != nil {
		t.Fatal(err)
	}
	day := time.Date(2026, 9, 30, 0, 0, 0, 0, time.UTC)
	p, err := ParseCathayPortfolio(body, "00878", day)
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2891"] != 922437000 || p.Weights["2891"] != 9.65 || p.Shares["2882"] != 378840486 || len(p.Shares) < 20 {
		t.Fatal(p.TradeDate, p.Shares["2891"], p.Weights["2891"], p.Shares["2882"], len(p.Shares))
	}
	if p, err = ParseCathayPortfolio([]byte(`{"result":[],"success":true}`), "00878", day); err != nil || p != nil {
		t.Fatal("no stocks", p, err)
	}
	// A day before the ETF existed (00400A on 2024-12-31).
	if p, err = ParseCathayPortfolio([]byte(`{"result":null,"returnCode":"4005","success":false,"returnMessage":"查無資料"}`), "00400A", day); err != nil || p != nil {
		t.Fatal("before the ETF", p, err)
	}
	if _, err = ParseCathayPortfolio([]byte(`{"result":{"FundCode":["required"]},"success":false}`), "00878", day); err == nil {
		t.Fatal("an error page accepted")
	}
}

// 群益's portfolio of 00982A (fund 399) announced on 2026-09-30 holds the
// close of 2026-09-29: 2330 1,794,000 shares at 8.9436%.
func TestParseCapitalPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/capital-buyback-399-20260930.json")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseCapitalPortfolio(body, "00982A")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-29" || p.Fund != "群益台灣精選強棒主動式ETF基金" || p.NAV != 49645915966 || p.Shares["2330"] != 1794000 || p.Weights["2330"] != 8.9436 || len(p.Shares) < 40 {
		t.Fatal(p.TradeDate, p.Fund, p.NAV, p.Shares["2330"], p.Weights["2330"], len(p.Shares))
	}
	if p, err = ParseCapitalPortfolio([]byte(`{"code":200,"data":null}`), "00982A"); err != nil || p != nil {
		t.Fatal("no portfolio", p, err)
	}
}
