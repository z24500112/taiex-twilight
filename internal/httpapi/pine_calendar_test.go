package httpapi

import "testing"

func TestPineCalendarDistinguishesClosuresFromUnknownDays(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) VALUES
	  ('all','2035-01-04',true,'test'), ('all','2035-01-06',true,'test');
	  INSERT INTO market_holidays(date,description) VALUES ('2035-01-04','test closure');
	  INSERT INTO market_calendar(date,is_open,source) VALUES
	  ('2035-01-04',true,'國內市場年度休市表＋臺指期交易規則'),
	  ('2035-01-05',true,'fixture'),
	  ('2035-01-08',true,'國內市場年度休市表＋臺指期交易規則'),
	  ('2035-01-09',false,'歷史交易日曆'),
	  ('2035-01-10',true,'歷史交易日資料'),
	  ('2025-12-25',false,'歷史交易日曆'),
	  ('2025-12-26',true,'歷史交易日曆')`)
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-calendar?from=2035-01-04&to=2035-01-07", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	want := []any{false, nil, true, false}
	days := out["items"].([]any)
	if len(days) != len(want) {
		t.Fatal(days)
	}
	for i, d := range days {
		if got := d.(map[string]any)["open"]; got != want[i] {
			t.Fatalf("day %d: got %v, want %v", i, got, want[i])
		}
	}
	status, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-calendar?from=2035-01-08&to=2035-01-10", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	days = out["items"].([]any)
	if len(days) != 3 || days[0].(map[string]any)["open"] != true || days[1].(map[string]any)["open"] != false ||
		days[2].(map[string]any)["open"] != true {
		t.Fatal(days)
	}
	status, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-calendar?from=2025-12-25&to=2025-12-26", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	days = out["items"].([]any)
	if len(days) != 2 {
		t.Fatal(days)
	}
	closed, open := days[0].(map[string]any), days[1].(map[string]any)
	if closed["open"] != false || closed["multi_day_open"] != true || open["open"] != true || open["multi_day_open"] != nil {
		t.Fatal(days)
	}
	status, _ = otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-calendar?from=2035-01-01&to=2037-01-01", nil)
	if status != 400 {
		t.Fatal(status)
	}
	status, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-calendar?history=all&from=2035-01-01&to=2037-01-01", nil)
	if status != 200 {
		t.Fatal(status, out)
	}
	days = out["items"].([]any)
	if len(days) != 732 || days[3].(map[string]any)["open"] != false || days[7].(map[string]any)["open"] != true {
		t.Fatal("historical calendar lost confirmed dates")
	}
}
