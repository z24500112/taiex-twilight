package provider

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestParseTWSEValuationCodes(t *testing.T) {
	day := time.Date(2023, 12, 19, 0, 0, 0, 0, time.UTC)
	page := `{"stat":"OK","date":"20231219","fields":["證券代號","證券名稱","收盤價"],"data":[["1101","台泥","34.85"],["6472 ","保瑞","700"]]}`
	for text, want := range map[string]int{page: 2, strings.Replace(page, "20231219", "20231218", 1): 0, strings.Replace(page, "證券代號", "代號", 1): 0, `{"stat":"很抱歉，沒有符合條件的資料!"}`: 0} {
		var body map[string]any
		if err := json.Unmarshal([]byte(text), &body); err != nil {
			t.Fatal(err)
		}
		codes, err := ParseTWSEValuationCodes(body, day)
		if len(codes) != want || (err == nil) != (want > 0) || want > 0 && !codes["6472"] {
			t.Fatal(text, codes, err)
		}
	}
}

func TestParseTPExValuations(t *testing.T) {
	day := time.Date(2024, 3, 12, 0, 0, 0, 0, time.UTC)
	parse := func(text string) (map[string]Valuation, bool, error) {
		t.Helper()
		var body map[string]any
		if err := json.Unmarshal([]byte(text), &body); err != nil {
			t.Fatal(err)
		}
		return ParseTPExValuations(body, day)
	}
	page := `{"stat":"ok","date":"20240312","tables":[{"totalCount":2,"fields":["股票代號","公司名稱","本益比","每股股利","股利年度","殖利率(%)","股價淨值比"],"data":[["4442","竣邦-KY         ","13.38","0.80000000",112,"0","1.35"],["1258","其祥","N/A","0",112,"2.5","1,000.5"]]}]}`
	list, ok, err := parse(page)
	if err != nil || !ok || len(list) != 2 || list["4442"] != (Valuation{13.38, 1.35, 0}) || list["1258"] != (Valuation{0, 1000.5, 2.5}) {
		t.Fatal(list, ok, err)
	}
	if list, ok, err := parse(`{"stat":"ok","date":"20240312","tables":[{"totalCount":0,"fields":[],"data":[]}]}`); err != nil || ok || list != nil {
		t.Fatal(list, ok, err)
	}
	for name, bad := range map[string]string{
		"another day": strings.Replace(page, "20240312", "20240311", 1), "rows missing": strings.Replace(page, `"totalCount":2`, `"totalCount":3`, 1),
		"other columns": strings.Replace(page, "股價淨值比", "淨值比", 1), "no figure": strings.Replace(page, `"1.35"`, `"--"`, 1), "an error": `{"stat":"error"}`,
	} {
		if list, ok, err := parse(bad); err == nil {
			t.Fatal(name, list, ok)
		}
	}
}
