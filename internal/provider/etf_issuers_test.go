package provider

import (
	"crypto/x509"
	"encoding/pem"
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

// 大華銀's 00918 announced on 2026-10-01 holds the close of 2026-09-30:
// 2887 299,194,380 shares at 7.87%.
func TestParseUOBPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/uob-pcf-88329556-20261001.json")
	if err != nil {
		t.Fatal(err)
	}
	list, err := os.ReadFile("testdata/uob-etf-list.json")
	if err != nil {
		t.Fatal(err)
	}
	etfs, err := ParseUOBETFs(list)
	if err != nil || etfs["00918"].Code != "88329556" || etfs["009815"].Code != "00648622" {
		t.Fatal(etfs, err)
	}
	p, err := ParseUOBPortfolio(body, "00918")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2887"] != 299194380 || p.Weights["2887"] != 7.87 || len(p.Shares) < 25 {
		t.Fatal(p.TradeDate, p.Shares["2887"], p.Weights["2887"], len(p.Shares))
	}
	if _, err = ParseUOBPortfolio(body, "00919"); err == nil {
		t.Fatal("another ETF accepted")
	}
}

// 復華's list page puts each ticker before its fund link; 00929 (ETF21) held
// 2357 6,445,000 shares at 3.966% on 2026-09-30.
func TestParseFuhwa(t *testing.T) {
	page, err := os.ReadFile("testdata/fuhwa-etf-list.html")
	if err != nil {
		t.Fatal(err)
	}
	list, err := ParseFuhwaETFs(page)
	if err != nil {
		t.Fatal(err)
	}
	if list["00929"].Code != "ETF21" || list["00731"].Code != "ETF08" || list["00991A"].Code != "ETF23" {
		t.Fatal(list)
	}
	body, err := os.ReadFile("testdata/fuhwa-assets-ETF21-20260930.json")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseFuhwaPortfolio(body, "00929")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2357"] != 6445000 || p.Weights["2357"] != 3.966 || len(p.Shares) < 40 {
		t.Fatal(p.TradeDate, p.Shares["2357"], p.Weights["2357"], len(p.Shares))
	}
	if p, err = ParseFuhwaPortfolio([]byte(`{"result":[],"status":0}`), "00929"); err != nil || p != nil {
		t.Fatal("holiday", p, err)
	}
}

// 野村's 00935 held 2330 5,034,000 shares (23.57%) at 2026-09-30's close; a
// day before its history answers StatusCode 5.
func TestParseNomuraPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/nomura-assets-00935-20260930.json")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseNomuraPortfolio(body, "00935")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2330"] != 5034000 || p.Weights["2330"] != 23.57 || p.Shares["TX"] != 0 || len(p.Shares) != 50 {
		t.Fatal(p.TradeDate, p.Shares["2330"], p.Weights["2330"], len(p.Shares))
	}
	if p, err = ParseNomuraPortfolio([]byte(`{"StatusCode":5,"Entries":null}`), "00935"); err != nil || p != nil {
		t.Fatal("before its history", p, err)
	}
}

// 凱基's list names its ETFs by the exchange's short name; 00915 announced on
// 2026-10-01 held 2303 8,994,000 shares (8.36%) at 2026-09-30's close.
func TestParseKGI(t *testing.T) {
	list, err := os.ReadFile("testdata/kgi-redemption-list.html")
	if err != nil {
		t.Fatal(err)
	}
	etfs, err := ParseKGIETFs(list)
	if err != nil || etfs["凱基優選高股息30"].Code != "J015" || etfs["主動凱基台灣"].Code != "J024" || etfs["凱基台灣TOP50"].Code != "J023" {
		t.Fatal(etfs, err)
	}
	body, err := os.ReadFile("testdata/kgi-redemption-J015-20261001.html")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseKGIPortfolio(body, "00915")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2303"] != 8994000 || p.Weights["2303"] != 8.36 || p.Shares["2891"] != 17794000 || len(p.Shares) != 30 {
		t.Fatal(p.TradeDate, p.Shares["2303"], p.Weights["2303"], len(p.Shares))
	}
	if _, err = ParseKGIPortfolio(body, "00938"); err == nil {
		t.Fatal("another ETF accepted")
	}
}

// 統一's PCF page lists its funds; 00939 (46YTW) announced on 2026-10-01
// held 2881 13,376,650 shares (7.21%) at 2026-09-30's close, the futures
// aside.
func TestParseEzmoney(t *testing.T) {
	list, err := os.ReadFile("testdata/ezmoney-pcf-list.html")
	if err != nil {
		t.Fatal(err)
	}
	etfs, err := ParseEzmoneyETFs(list)
	if err != nil || etfs["00939"].Code != "46YTW" || etfs["00403A"].Code != "63YTW" || len(etfs) != 11 {
		t.Fatal(etfs, err)
	}
	body, err := os.ReadFile("testdata/ezmoney-pcf-46YTW-1151001.json")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseEzmoneyPortfolio(body, "00939")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2881"] != 13376650 || p.Weights["2881"] != 7.21 || p.Shares["TX"] != 0 || len(p.Shares) != 40 {
		t.Fatal(p.TradeDate, p.Shares["2881"], p.Weights["2881"], len(p.Shares))
	}
	if p, err = ParseEzmoneyPortfolio([]byte(`{"pcf":[],"asset":[]}`), "00939"); err != nil || p != nil {
		t.Fatal("no portfolio", p, err)
	}
}

// 永豐's 00888 announced on 2026-10-01: 資料日期 2026/09/30, 2330 2,615,266
// shares (28.84%).
func TestParseSinopacPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/sinopac-pcf-00888-20261001.html")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseSinopacPortfolio(body, "00888")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2330"] != 2615266 || p.Weights["2330"] != 28.84 || p.Shares["2303"] != 27731276 || len(p.Shares) != 56 {
		t.Fatal(p.TradeDate, p.Shares["2330"], p.Weights["2330"], len(p.Shares))
	}
	if _, err = ParseSinopacPortfolio(body, "00930"); err == nil {
		t.Fatal("another ETF accepted")
	}
	if p, err = ParseSinopacPortfolio([]byte(`<html><body>查無資料</body></html>`), "00888"); err != nil || p != nil {
		t.Fatal("no portfolio", p, err)
	}
}

// 台新's 00936 announced on 2026-10-01 held 2451 879,000 shares (6.1378%) at
// 2026-09-30's close; its codes carry a " TT" suffix.
func TestParseTaishinPortfolio(t *testing.T) {
	body, err := os.ReadFile("testdata/taishin-pcf-00936-20261001.html")
	if err != nil {
		t.Fatal(err)
	}
	p, err := ParseTaishinPortfolio(body, "00936")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2451"] != 879000 || p.Weights["2451"] != 6.1378 || p.Shares["3260"] != 641000 || len(p.Shares) != 30 {
		t.Fatal(p.TradeDate, p.Shares["2451"], p.Weights["2451"], len(p.Shares))
	}
	if _, err = ParseTaishinPortfolio(body, "00947"); err == nil {
		t.Fatal("another ETF accepted")
	}
}

// 兆豐's form carries its hidden fields and its funds by number; 00690 (fund
// 5) announced on 2026-10-01 held 2330 694,291 shares (25.02%) at
// 2026-09-30's close.
func TestParseMega(t *testing.T) {
	page, err := os.ReadFile("testdata/mega-trade-pcf.html")
	if err != nil {
		t.Fatal(err)
	}
	s, err := newMegaSession(nil, nil, page)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Funds) != 10 || s.Funds[0] != "5" || s.Funds[3] != "18" || s.fields.Get("__VIEWSTATEGENERATOR") != "4D5B08C0" || len(s.fields.Get("__VIEWSTATE")) < 1000 {
		t.Fatal(s.Funds, s.fields.Get("__VIEWSTATEGENERATOR"))
	}
	body, err := os.ReadFile("testdata/mega-pcf-5-20261001.html")
	if err != nil {
		t.Fatal(err)
	}
	if MegaTicker(body) != "00690" {
		t.Fatal(MegaTicker(body))
	}
	p, err := ParseMegaPortfolio(body, "00690")
	if err != nil {
		t.Fatal(err)
	}
	if p.TradeDate != "2026-09-30" || p.Shares["2330"] != 694291 || p.Weights["2330"] != 25.02 || p.Shares["2454"] != 242461 || len(p.Shares) != 30 {
		t.Fatal(p.TradeDate, p.Shares["2330"], p.Weights["2330"], len(p.Shares))
	}
	if _, err = ParseMegaPortfolio(body, "00921"); err == nil {
		t.Fatal("another ETF accepted")
	}
}

// The embedded intermediates parse: 大華銀's server leaves its issuer out.
func TestIssuerIntermediates(t *testing.T) {
	b, err := issuerCertFiles.ReadFile("certs/chunghwa-gcc-r46-ov-tls-ca-2025.pem")
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(b)
	if block == nil {
		t.Fatal("no PEM block")
	}
	c, err := x509.ParseCertificate(block.Bytes)
	if err != nil || c.Subject.CommonName != "Chunghwa Telecom GCC R46 OV TLS CA 2025" || c.Issuer.CommonName != "GlobalSign Root R46" || !c.IsCA {
		t.Fatal(c.Subject, c.Issuer, err)
	}
	if issuerTransport() == nil {
		t.Fatal("no transport")
	}
}
