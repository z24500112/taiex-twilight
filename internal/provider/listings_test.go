package provider

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestListingDatesAndTerminations(t *testing.T) {
	for _, tc := range []struct {
		title string
		want  bool
		date  string
	}{
		{"公告自115年10月30日起終止與特力屋股份有限公司（股票代號：7867）簽訂之興櫃股票櫃檯買賣契約", true, "2026-10-30"},
		{"公告台揚科技股份有限公司上市股票（代號：2314）將自本（115）年12月21日終止上市", true, "2026-12-21"},
		{"證券代號：00838B，自111年5月31日起終止櫃檯買賣", true, "2022-05-31"},
		{"股票代號：8908 自115年10月16日起轉上市並終止上櫃", false, ""},
		{"公司代號：6949 自115年10月16日舊股票終止上市及換發新股票", false, ""},
		{"證券商代號：9347 自115年10月16日終止營業", false, ""},
		{"股票代號：1234 暫停交易", false, ""},
	} {
		end, ok := ParseListingEnd(tc.title, "tpex", "source")
		if ok != tc.want || end.Date != tc.date {
			t.Fatalf("%s: %+v %v", tc.title, end, ok)
		}
	}
}
func TestISINRejectsIncompleteAndStale(t *testing.T) {
	body := `<h2>最近更新日期:2026/11/15</h2><table><tr><td>股票</td></tr>`
	for i := 1000; i < 1900; i++ {
		body += fmt.Sprintf(`<tr><td>%d　測試</td><td>ISIN</td><td>2026/11/16</td><td>上市</td><td>產業</td><td>ESVUFR</td></tr>`, i)
	}
	body += `<tr><td>ETF</td></tr><tr><td>0050　元大台灣50</td><td>TW0000050004</td><td>2003/06/30</td><td>上市</td><td></td><td>CEOGEU</td></tr>`
	body += `<tr><td>認購權證</td></tr>`
	body += `<tr><td>12345　權證</td><td>ISIN</td><td>2026/11/15</td><td></td><td></td><td>RWSCCA</td></tr></table>`
	rows, e := ParseISIN([]byte(body), "twse", "source", "2026-11-15")
	if e != nil || len(rows) != 901 || rows[0].Date != "2026-11-16" || rows[0].ISIN != "" {
		t.Fatal(len(rows), e)
	}
	if fund := rows[len(rows)-1]; fund.Symbol != "0050" || fund.Kind != "etf" || fund.ISIN != "TW0000050004" {
		t.Fatal(fund)
	}
	if _, e = ParseISIN([]byte(body), "twse", "source", "2026-11-16"); e == nil {
		t.Fatal("stale roster accepted")
	}
	if _, e = ParseISIN([]byte(`<h2>最近更新日期:2026/11/15</h2>`), "twse", "source", "2026-11-15"); e == nil {
		t.Fatal("empty roster accepted")
	}
}
func TestListingHTTPFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503); fmt.Fprint(w, "unavailable") }))
	defer server.Close()
	o := NewOfficial()
	if _, e := o.listingBody(context.Background(), server.URL); e == nil {
		t.Fatal("503 accepted")
	}
	server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(40 * time.Millisecond); fmt.Fprint(w, "late") })
	o.HTTP.Timeout = time.Millisecond
	if _, e := o.listingBody(context.Background(), server.URL); e == nil {
		t.Fatal("timeout accepted")
	}
}
func TestOfficialListingLiveReadOnly(t *testing.T) {
	day := os.Getenv("LISTING_LIVE_DAY")
	if day == "" {
		t.Skip("opt-in live read-only check")
	}
	s, e := NewOfficial().ListingSnapshot(context.Background(), day)
	if e != nil {
		t.Fatal(e)
	}
	b := []string{}
	for _, r := range s.Listings {
		if r.Symbol == "7848" || r.Symbol == "7967" {
			b = append(b, fmt.Sprint(r))
		}
	}
	t.Logf("rows=%d ends=%d sources=%d examples=%s", len(s.Listings), len(s.Ends), len(s.Sources), strings.Join(b, ";"))
}
