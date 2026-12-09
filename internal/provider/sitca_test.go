package provider

import (
	"os"
	"testing"
)

func TestParseSITCAForm(t *testing.T) {
	page, err := os.ReadFile("testdata/sitca-in2630-form.html")
	if err != nil {
		t.Fatal(err)
	}
	s, err := ParseSITCAForm(page)
	if err != nil {
		t.Fatal(err)
	}
	if s.hidden.Get("__VIEWSTATE") == "" || s.hidden.Get("__EVENTVALIDATION") == "" || s.button != "查詢" {
		t.Fatalf("form state: %v %q", s.hidden, s.button)
	}
	if s.Quarters[0] != "202112" || s.Quarters[len(s.Quarters)-1] != "202609" || len(s.Quarters) != 20 {
		t.Fatalf("quarters %v", s.Quarters)
	}
	if s.Companies[0] != "A0001" || len(s.Companies) != 36 {
		t.Fatalf("companies %v", s.Companies)
	}
	if _, err := ParseSITCAForm([]byte("<html>維護中</html>")); err == nil {
		t.Fatal("maintenance page accepted")
	}
}

// The 2026 Q3 report of Yuanta (A0005): only domestic listed and OTC stocks
// are kept, each with the fund named on the first row of its holdings.
func TestParseSITCAHoldings(t *testing.T) {
	page, err := os.ReadFile("testdata/sitca-in2630-a0005-202609.html")
	if err != nil {
		t.Fatal(err)
	}
	holdings, err := ParseSITCAHoldings(page)
	if err != nil {
		t.Fatal(err)
	}
	var wafer []SITCAHolding
	for _, h := range holdings {
		if h.Kind != "國內上市" && h.Kind != "國內上櫃" {
			t.Fatalf("kept %+v", h)
		}
		if h.Symbol == "6182" {
			wafer = append(wafer, h)
		}
	}
	if len(wafer) != 2 || wafer[0].Fund != "元大富櫃50基金" || wafer[0].Amount != 13699000 || *wafer[0].NAVPercent != 1.28 ||
		wafer[1].Fund != "元大卓越基金" || wafer[1].Amount != 172900000 {
		t.Fatalf("6182: %+v", wafer)
	}
	empty, err := ParseSITCAHoldings([]byte(`<select name="ctl00$ContentPlaceHolder1$ddlQ_YM"></select><p>查無資料</p>`))
	if err != nil || len(empty) != 0 {
		t.Fatal("company without funds", empty, err)
	}
	if _, err := ParseSITCAHoldings([]byte("<html>錯誤</html>")); err == nil {
		t.Fatal("error page accepted")
	}
}

func TestParseInsiderHistory(t *testing.T) {
	page, err := os.ReadFile("testdata/mops-stapap1-6182-11509.html")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := ParseInsiderHistory(page, "6182", "2026-09-30")
	if err != nil {
		t.Fatal(err)
	}
	if rows[0].Title != "董事長本人" || rows[0].Shares != 13064185 || rows[0].Related != 10527 || rows[0].Month != "2026-09-30" || rows[0].Published != "" {
		t.Fatalf("first line %+v", rows[0])
	}
	if _, err := ParseInsiderHistory(page, "6182", "2026-08-31"); err != ErrNoInsiderReport {
		t.Fatal("another month accepted", err)
	}
	if _, err := ParseInsiderHistory([]byte("<html><body>僅提供86年11月之後資料</body></html>"), "6182", "1996-01-31"); err != ErrNoInsiderReport {
		t.Fatal("empty page", err)
	}
	if _, err := ParseInsiderHistory([]byte("<html><body>Please try again later</body></html>"), "6182", "2026-09-30"); err == nil || err == ErrNoInsiderReport {
		t.Fatal("unknown page taken as no report", err)
	}
}
