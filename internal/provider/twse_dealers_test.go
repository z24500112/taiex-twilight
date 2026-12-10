package provider

import (
	"os"
	"testing"
)

// The exchange's dealer table of 2011-12-30: 2330 bought 422,000 and sold
// 663,000 shares.
func TestParseTWSEDealerSummary(t *testing.T) {
	body, err := os.ReadFile("testdata/twse-twt43u-20111230.json")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := ParseTWSEDealerSummary(body)
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, r := range rows {
		if r.Symbol == "2330" {
			found = r.Buy == 422000 && r.Sell == 663000
		}
	}
	if len(rows) != 3686 || !found {
		t.Fatal(len(rows), found)
	}
	if rows, err = ParseTWSEDealerSummary([]byte(`{"stat":"很抱歉，沒有符合條件的資料!"}`)); err != nil || rows != nil {
		t.Fatal("closed day", rows, err)
	}
	if _, err = ParseTWSEDealerSummary([]byte(`{"stat":"查詢日期小於093年12月17日，請重新查詢!"}`)); err == nil {
		t.Fatal("too early accepted")
	}
	if _, err = ParseTWSEDealerSummary([]byte(`{"stat":"OK","fields":["代號","買賣超"],"data":[["2330","1"]]}`)); err == nil {
		t.Fatal("other fields accepted")
	}
}
