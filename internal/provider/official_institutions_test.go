package provider

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

func readReport(t *testing.T, name string) map[string]any {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err = json.Unmarshal(b, &body); err != nil {
		t.Fatal(err)
	}
	return body
}

func day(s string) time.Time {
	d, _ := time.Parse(time.DateOnly, s)
	return d
}

// The TWSE report in its three layouts (the samples are cut to three rows):
// one dealer pair until 2014-11, their own trading and hedging from
// 2014-12, the foreign dealers apart from 2017-12-18.
func TestParseTWSEInstitutions(t *testing.T) {
	cases := []struct {
		file, date, symbol string
		want               InstitutionFlow
	}{
		{"twse-t86-20130220.json", "2013-02-20", "2330", InstitutionFlow{DealerBuy: 597000, DealerSell: 2459000}},
		// 3665's dealers: own 27,000/44,000 and hedging 237,000/34,000.
		{"twse-t86-20160601.json", "2016-06-01", "3665", InstitutionFlow{56141, 416000, 0, 0, 264000, 78000}},
		{"twse-t86-20260610.json", "2026-06-10", "2330", InstitutionFlow{22444418, 37987280, 116156, 119953, 4165628, 4896542}},
	}
	for _, c := range cases {
		rows, ok, err := ParseTWSEInstitutions(readReport(t, c.file), day(c.date))
		if err != nil || !ok || len(rows) != 3 {
			t.Fatal(c.file, ok, err, len(rows))
		}
		got := rows[c.symbol]
		if c.date == "2013-02-20" {
			got.ForeignBuy, got.ForeignSell, got.TrustBuy, got.TrustSell = 0, 0, 0, 0
		}
		if got != c.want {
			t.Fatal(c.file, got)
		}
	}
	if _, _, err := ParseTWSEInstitutions(readReport(t, "twse-t86-20260610.json"), day("2026-06-11")); err == nil {
		t.Fatal("a report of another day accepted")
	}
	if rows, ok, err := ParseTWSEInstitutions(map[string]any{"stat": "很抱歉，沒有符合條件的資料!"}, day("2026-06-13")); err != nil || ok || rows != nil {
		t.Fatal("closed day", ok, err)
	}
	bad := readReport(t, "twse-t86-20260610.json")
	bad["fields"] = []any{"證券代號", "證券名稱", "買進"}
	if _, _, err := ParseTWSEInstitutions(bad, day("2026-06-10")); err == nil {
		t.Fatal("other columns accepted")
	}
}

// The TPEx report in its two layouts; its dates are in the ROC calendar.
func TestParseTPExInstitutions(t *testing.T) {
	rows, ok, err := ParseTPExInstitutions(readReport(t, "tpex-3insti-20150610.json"), day("2015-06-10"))
	// 006201's dealers: own 0/0 and hedging 8,000/1,000.
	if err != nil || !ok || len(rows) != 3 || rows["006201"] != (InstitutionFlow{DealerBuy: 8000, DealerSell: 1000}) ||
		rows["6182"] != (InstitutionFlow{ForeignBuy: 401000, ForeignSell: 4000}) {
		t.Fatal(ok, err, rows)
	}
	rows, ok, err = ParseTPExInstitutions(readReport(t, "tpex-3insti-20260610.json"), day("2026-06-10"))
	if err != nil || !ok || rows["3324"] != (InstitutionFlow{867528, 1881977, 0, 0, 193942, 403736}) {
		t.Fatal(ok, err, rows["3324"])
	}
	if _, _, err = ParseTPExInstitutions(readReport(t, "tpex-3insti-20260610.json"), day("2026-06-11")); err == nil {
		t.Fatal("a report of another day accepted")
	}
	empty := map[string]any{"stat": "ok", "tables": []any{map[string]any{}, map[string]any{"date": "103/11/28",
		"fields": []any{"代號", "名稱", "外資及陸資買股數", "外資及陸資賣股數", "外資及陸資淨買股數", "投信買進股數", "投信賣股數", "投信淨買股數", "自營淨買股數", "自營商(自行買賣)買股數", "自營商(自行買賣)賣股數", "自營商(自行買賣)淨買股數", "自營商(避險)買股數", "自營商(避險)賣股數", "自營商(避險)淨買股數", "三大法人買賣超股數"},
		"data":   []any{}}}}
	if rows, ok, err = ParseTPExInstitutions(empty, day("2014-11-28")); err != nil || ok || rows != nil {
		t.Fatal("a day before the report", ok, err)
	}
}
