package provider

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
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
	if s.Companies[0] != "A0001" || len(s.Companies) != 36 || s.CompanyName("A0001") != "兆豐投信" {
		t.Fatalf("companies %v %q", s.Companies, s.CompanyName("A0001"))
	}
	if s.quarter != "202609" {
		t.Fatalf("selected quarter %q", s.quarter)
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
	// A company that has left public offering has no page for any month.
	if _, err := ParseInsiderHistory([]byte("<html><body><div id=\"div01\"><center><h3>該 8183 公開發行公司不繼續公開發行！</h3></div></body></html>"), "8183", "2026-09-30"); err != ErrNoInsiderReport {
		t.Fatal("left public offering", err)
	}
	// A delisted company has no page for any month, even one it was listed in
	// (3682 亞太電 was delisted on 2023-12-15; job 172026 asked for 2023-05).
	for _, page := range []string{
		"<html><body><div id=\"div01\"><center><h3>該 3682 上市公司已下市！</h3></div></body></html>",
		"<html><body><div id=\"div01\"><center><h3>該 8418 上櫃公司已下櫃！</h3></div></body></html>",
	} {
		if _, err := ParseInsiderHistory([]byte(page), "3682", "2023-05-31"); !errors.Is(err, ErrInsiderDelisted) || !errors.Is(err, ErrNoInsiderReport) {
			t.Fatal("delisted", page, err)
		}
	}
	if _, err := ParseInsiderHistory([]byte("<html><body>Please try again later</body></html>"), "6182", "2026-09-30"); err == nil || err == ErrNoInsiderReport {
		t.Fatal("unknown page taken as no report", err)
	}
}

// sitcaPage is a report page that answers for a quarter and company, with
// the form state given and one holding of the company's fund.
func sitcaPage(state, quarter, company string) string {
	return fmt.Sprintf(`<form><input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="%s" />
<select name="ctl00$ContentPlaceHolder1$ddlQ_YM" id="ctl00_ContentPlaceHolder1_ddlQ_YM"><option value="202606">2026 年 06 月</option><option selected="selected" value="%s">x</option></select>
<select name="ctl00$ContentPlaceHolder1$ddlQ_Comid" id="ctl00_ContentPlaceHolder1_ddlQ_Comid"><option selected="selected" value="%s">%s</option></select>
<table><tr><td class=DTHeader>基金名稱</td></tr><tr><td rowspan=1>%s基金</td><td>國內上市</td><td>2330</td><td>台積電</td><td>1,000</td><td></td><td></td><td></td><td>1.5</td></tr></table></form>`,
		state, quarter, company, company, company)
}

type sitcaTransport func(form url.Values) string

func (f sitcaTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	body, _ := io.ReadAll(r.Body)
	form, _ := url.ParseQuery(string(body))
	return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(f(form))), Request: r}, nil
}

// The page lists the companies of its selected quarter, and answers a query
// that changes the quarter for that quarter's first company. The query is
// posted again from the page returned; a page that still answers for another
// company is an error.
func TestSITCAHoldingsSwitchesQuarter(t *testing.T) {
	var posted []string
	serve := func(form url.Values) string {
		state, quarter, company := form.Get("__VIEWSTATE"), form.Get(sitcaField+"ddlQ_YM"), form.Get(sitcaField+"ddlQ_Comid")
		posted = append(posted, state+" "+quarter+" "+company)
		if form.Get(sitcaField+"ddlQ_Comid1") != "" || form.Get(sitcaField+"BtnQuery") != "查詢" {
			t.Errorf("form %v", form)
		}
		if state != "s-"+quarter {
			return sitcaPage("s-"+quarter, quarter, "A0001")
		}
		return sitcaPage("s-"+quarter, quarter, company)
	}
	s := &SITCASession{official: &Official{}, client: &http.Client{Transport: sitcaTransport(serve)}, hidden: url.Values{"__VIEWSTATE": {"s-202609"}},
		button: "查詢", quarter: "202609"}
	holdings, err := s.Holdings(t.Context(), "202606", "A0005")
	if err != nil || len(holdings) != 1 || holdings[0].Fund != "A0005基金" || holdings[0].Amount != 1000 {
		t.Fatal("switched quarter", holdings, err)
	}
	if len(posted) != 2 || posted[0] != "s-202609 202606 A0005" || posted[1] != "s-202606 202606 A0005" {
		t.Fatal("posts", posted)
	}
	// The quarter's page answers the next company's query at once.
	if holdings, err = s.Holdings(t.Context(), "202606", "A0009"); err != nil || holdings[0].Fund != "A0009基金" || len(posted) != 3 {
		t.Fatal("same quarter", holdings, err, posted)
	}
	s.client.Transport = sitcaTransport(func(form url.Values) string { return sitcaPage("s-x", form.Get(sitcaField+"ddlQ_YM"), "A0001") })
	if _, err = s.Holdings(t.Context(), "202606", "A0005"); err == nil || !strings.Contains(err.Error(), "不符") {
		t.Fatal("another company's page accepted", err)
	}
	s.client.Transport = sitcaTransport(func(url.Values) string { return sitcaPage("s-x", "202609", "A0005") })
	if _, err = s.Holdings(t.Context(), "202606", "A0005"); err == nil {
		t.Fatal("another quarter's page accepted")
	}
}
