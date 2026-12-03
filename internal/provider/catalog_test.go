package provider

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCatalogueDedicatedQueries(t *testing.T) {
	for _, tc := range []struct{ id, path, key string }{{"TaiwanStockTradingDailyReport", "/api/v4/taiwan_stock_trading_daily_report", "date"}, {"TaiwanStockTradingDailyReportSecIdAgg", "/api/v4/taiwan_stock_trading_daily_report_secid_agg", "start_date"}, {"TaiwanStockKBar", "/api/v4/data", "start_date"}} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != tc.path || r.URL.Query().Get(tc.key) != "2025-10-27" {
				t.Error(r.URL)
			}
			if r.Header.Get("Authorization") != "Bearer mock" || r.URL.Query().Has("token") {
				t.Error("token")
			}
			w.Write([]byte(`{"status":200,"data":[]}`))
		}))
		c := New("mock")
		c.BaseURL = srv.URL + "/api/v4/data"
		d, ok := Lookup(tc.id)
		if !ok {
			t.Fatal(tc.id)
		}
		if _, e := c.Dataset(context.Background(), d, "0050", "2025-10-27", "2025-10-27", "981m"); e != nil {
			t.Fatal(e)
		}
		srv.Close()
	}
	d, _ := Lookup("TaiwanStockTradingDailyReportSecIdAgg")
	if _, e := d.Query("2330", "2025-01-01", "2025-01-02", ""); e == nil {
		t.Fatal("missing broker accepted")
	}
	seen := map[string]bool{}
	for _, d := range Catalog {
		if seen[d.ID] || d.ID == "" || d.Name == "" || d.Units == "" {
			t.Fatal(d.ID)
		}
		seen[d.ID] = true
	}
}
func TestCalendarOpenEventsNotHolidays(t *testing.T) {
	rows := []map[string]any{{"Name": "國曆新年開始交易日", "Date": "1150102"}, {"Name": "農曆春節前最後交易日", "Date": "1150211"}, {"Name": "市場無交易，僅辦理結算交割作業", "Date": "1150212"}}
	days := HolidayRows(rows)
	if len(days) != 3 || !days[0].Open || !days[1].Open || days[2].Open || days[0].Date != "2026-01-02" {
		t.Fatal(days)
	}
}
