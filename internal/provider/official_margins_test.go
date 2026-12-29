package provider

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestParseMargins(t *testing.T) {
	day := time.Date(2021, 11, 4, 0, 0, 0, 0, time.UTC)
	parse := func(text, title string) (map[string]bool, bool, error) {
		t.Helper()
		var body map[string]any
		if err := json.Unmarshal([]byte(text), &body); err != nil {
			t.Fatal(err)
		}
		return ParseMargins(body, title, day)
	}
	twse := `{"stat":"OK","date":"20211104","tables":[{"title":"110年11月04日 信用交易統計","fields":["項目","買進"],"data":[["融資(交易單位)","401,555"]]},
 {"title":"110年11月04日 融資融券彙總 (全部)","fields":["代號","名稱","買進"],"data":[["0050","元大台灣50","15"],["1101 ","台泥","3"]]}]}`
	if list, ok, err := parse(twse, "融資融券彙總"); err != nil || !ok || len(list) != 2 || !list["0050"] || !list["1101"] {
		t.Fatal(list, ok, err)
	}
	tpex := `{"date":"20211104","stat":"ok","tables":[{"title":"融資融券餘額","date":"110/11/04","totalCount":1,"fields":["代號","名稱"],"data":[["00679B","元大美債20年"]]}]}`
	if list, ok, err := parse(tpex, "融資融券餘額"); err != nil || !ok || len(list) != 1 || !list["00679B"] {
		t.Fatal(list, ok, err)
	}
	// A day the market was closed.
	for _, closed := range []string{`{"stat":"很抱歉，沒有符合條件的資料"}`, strings.NewReplacer(`"totalCount":1`, `"totalCount":0`, `[["00679B","元大美債20年"]]`, `[]`).Replace(tpex)} {
		if list, ok, err := parse(closed, "融資融券餘額"); err != nil || ok || list != nil {
			t.Fatal(list, ok, err)
		}
	}
	for name, bad := range map[string]string{"another day": strings.Replace(tpex, "20211104", "20211103", 1), "cut short": strings.Replace(tpex, `"totalCount":1`, `"totalCount":2`, 1),
		"another table": strings.Replace(tpex, "融資融券餘額", "其他", 1), "other columns": strings.Replace(tpex, `["代號","名稱"]`, `["名稱","代號"]`, 1), "an error": `{"stat":"error"}`} {
		if _, ok, err := parse(bad, "融資融券餘額"); err == nil || ok {
			t.Fatal(name, ok, err)
		}
	}
}
