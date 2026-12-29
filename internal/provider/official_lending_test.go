package provider

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// 2106's seven alike trades of 2024-06-18 all count: FinMind keeps one.
func TestParseLending(t *testing.T) {
	from, to := time.Date(2024, 6, 17, 0, 0, 0, 0, time.UTC), time.Date(2024, 6, 18, 0, 0, 0, 0, time.UTC)
	parse := func(text string) (map[string]LendingDay, error) {
		t.Helper()
		var body map[string]any
		if err := json.Unmarshal([]byte(text), &body); err != nil {
			t.Fatal(err)
		}
		return ParseLending(body, from, to)
	}
	alike := strings.Repeat(`["113年06月18日","2106 建大","議借","14","2.50","30.1","113年12月18日",183,""],`, 7)
	page := `{"stat":"OK","fields":["成交日期","證券代號名稱","交易方式","成交數量(交易單位)","成交費率","成交日收盤價","約定還券日期","約定借券天數","費率異動"],"data":[` + alike +
		`["113年06月18日","00920 富邦ESG綠色電力","競價","1,002","3.00","13.04","113年12月18日",183,""],["113年06月17日","2106 建大","議借","3","2.50","30.1","113年12月17日",183,""]],"notes":["成交總筆數：9筆","成交總張數：1,103張","成交總價值：1.00元(依成交日收盤價計算)"]}`
	days, err := parse(page)
	if err != nil || len(days) != 2 {
		t.Fatal(days, err)
	}
	if d := days["2024-06-18"]; d.Trades != 8 || d.Lots != 1100 || d.BySymbol["2106"] != 98 || d.BySymbol["00920"] != 1002 {
		t.Fatal(d)
	}
	if d := days["2024-06-17"]; d.Trades != 1 || d.BySymbol["2106"] != 3 || len(d.BySymbol) != 1 {
		t.Fatal(d)
	}
	if days, err := parse(`{"stat":"很抱歉，沒有符合條件的資料"}`); err != nil || len(days) != 0 {
		t.Fatal(days, err)
	}
	for name, bad := range map[string]string{
		"a trade missing": strings.Replace(page, `["113年06月17日","2106 建大","議借","3","2.50","30.1","113年12月17日",183,""]`, `["113年06月17日","2106 建大","議借","2","2.50","30.1","113年12月17日",183,""]`, 1),
		"no totals":       strings.Replace(page, "成交總筆數", "總筆數", 1), "another day": strings.Replace(page, "113年06月17日", "113年06月19日", 1),
		"other columns": strings.Replace(page, "成交數量(交易單位)", "成交股數", 1), "no volume": strings.Replace(page, `"3","2.50"`, `"--","2.50"`, 1), "an error": `{"stat":"error"}`,
	} {
		if days, err := parse(bad); err == nil {
			t.Fatal(name, days)
		}
	}
}
