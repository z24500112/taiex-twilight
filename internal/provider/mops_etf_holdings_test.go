package provider

import (
	"os"
	"testing"
)

// The first three funds of MOPS's 2026 Q3 (ROC 115) report of the listed
// ETFs' holdings: 0050 (元大台灣卓越50) holds 2330 at 56.51% and 3665 at
// 0.43%, below SITCA's 1% cut-off.
func TestParseETFQuarterHoldings(t *testing.T) {
	page, err := os.ReadFile("testdata/mops-t78sb04-11503.html")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := ParseETFQuarterHoldings(page, 115, 3)
	if err != nil {
		t.Fatal(err)
	}
	funds := map[string]int{}
	ratio := map[string]float64{}
	for _, r := range rows {
		funds[r.Fund]++
		if r.Fund == "元大台灣卓越50證券投資信託基金" {
			ratio[r.Symbol] = r.Ratio
			if r.Company != "A00005" {
				t.Fatal("company", r)
			}
		}
	}
	if len(funds) != 3 || funds["元大台灣卓越50證券投資信託基金"] < 40 {
		t.Fatal("funds", funds)
	}
	if ratio["2330"] != 56.51 || ratio["3665"] != 0.43 || ratio["1216"] != 0.34 {
		t.Fatal("ratios", ratio["2330"], ratio["3665"], ratio["1216"])
	}
	if _, err = ParseETFQuarterHoldings(page, 115, 2); err == nil {
		t.Fatal("another quarter's page accepted")
	}
	none, err := ParseETFQuarterHoldings([]byte(`<html><body>查無符合條件之資料</body></html>`), 115, 4)
	if err != nil || none != nil {
		t.Fatal("empty quarter", none, err)
	}
	if _, err = ParseETFQuarterHoldings([]byte(`<html><table><tr><td>系統忙碌</td></tr></table></html>`), 115, 3); err == nil {
		t.Fatal("an unknown page accepted")
	}
}

// The active ETFs' report (t78sb39_q4) adds a column of the stock's market
// before its code: 國泰台股動能高息主動式 holds 3665 at 2.65% in 2026 Q3.
func TestParseActiveETFQuarterHoldings(t *testing.T) {
	page, err := os.ReadFile("testdata/mops-t78sb39-11503.html")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := ParseETFQuarterHoldings(page, 115, 3)
	if err != nil {
		t.Fatal(err)
	}
	ratio := map[string]float64{}
	funds := map[string]bool{}
	for _, r := range rows {
		funds[r.Fund] = true
		if r.Fund == "國泰台股動能高息主動式ETF證券投資信託基金" {
			ratio[r.Symbol] = r.Ratio
		}
	}
	if len(funds) != 2 || ratio["3665"] != 2.65 || ratio["1215"] != 0.07 || ratio["1303"] != 3.69 {
		t.Fatal(len(funds), ratio["3665"], ratio["1215"], ratio["1303"])
	}
}
