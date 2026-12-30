package provider

import (
	"os"
	"testing"
)

// 邁科 came to the exchange in November 2025: the table has its revenue of
// January 2025, when it was on the emerging market.
func TestParseMOPSRevenue(t *testing.T) {
	page, err := os.ReadFile("testdata/mops-t21sc03-sii-115-1.html")
	if err != nil {
		t.Fatal(err)
	}
	table, err := ParseMOPSRevenue(page)
	if err != nil || len(table) != 2 {
		t.Fatalf("%d companies, %v", len(table), err)
	}
	for symbol, want := range map[string][3]float64{"2330": {401255128e3, 335003568e3, 293288038e3}, "6831": {314337e3, 317149e3, 182713e3}} {
		got := table[symbol]
		if got.Month == nil || got.Previous == nil || got.LastYear == nil || *got.Month != want[0] || *got.Previous != want[1] || *got.LastYear != want[2] {
			t.Errorf("%s: %+v, want %v", symbol, got, want)
		}
	}
	page, err = os.ReadFile("testdata/mops-t21sc03-rotc-110-10-foreign.html")
	if err != nil {
		t.Fatal(err)
	}
	if none, err := ParseMOPSRevenue(page); err != nil || len(none) != 0 {
		t.Errorf("a month without foreign companies: %v, %v", none, err)
	}
	if _, err := ParseMOPSRevenue([]byte("<html><body>404</body></html>")); err == nil {
		t.Error("a page without the table was read as a month without companies")
	}
	if got, want := MOPSRevenueURL("otc/1", 2025, 3), "https://mopsov.twse.com.tw/nas/t21/otc/t21sc03_114_3_1.html"; got != want {
		t.Errorf("%s, want %s", got, want)
	}
}
