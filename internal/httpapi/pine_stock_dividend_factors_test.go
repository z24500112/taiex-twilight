package httpapi

import (
	"fmt"
	"testing"
)

// Yuanta (2885) has no registered share action. TradingView's Pine Screener
// read its closes divided by 1.03 before 2025-08-12 and by 1.04 before
// 2026-08-18 (testdata/pine-tv-taiwan-v6-screener-prices-20261207): the
// default basis adjusts the stock dividends of the dividend policy.
func TestPineDefaultBasisAdjustsStockDividends(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('2885','元大金','twse','stock'),('2884','玉山金','twse','stock'),('00940','元大台灣價值高息','twse','etf');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','2885','2025-07-07','cash','{"CashEarningsDistribution":1.55,"CashExDividendTradingDate":"2025-07-01","StockEarningsDistribution":0,"StockExDividendTradingDate":"","AnnouncementDate":"2025-06-16"}',1),
		('TaiwanStockDividend','2885','2025-08-18','stock','{"StockEarningsDistribution":0.3,"StockStatutorySurplus":0,"StockExDividendTradingDate":"2025-08-12","AnnouncementDate":"2025-07-28","AnnouncementTime":"16:21:09"}',2),
		('TaiwanStockDividend','2885','2026-08-24','draft','{"StockEarningsDistribution":0.5,"StockExDividendTradingDate":"2026-08-18","AnnouncementDate":"2026-07-01","AnnouncementTime":"09:00:00"}',3),
		('TaiwanStockDividend','2885','2026-08-24','stock','{"StockEarningsDistribution":0.4,"StockExDividendTradingDate":"2026-08-18","AnnouncementDate":"2026-08-03","AnnouncementTime":"09:10:49"}',4),
		('TaiwanStockDividend','2884','2025-07-28','stock','{"StockEarningsDistribution":0.10000194,"StockExDividendTradingDate":"2025-07-22","AnnouncementDate":"2025-07-01"}',5),
		('TaiwanStockDividend','00940','2025-07-28','stock','{"StockEarningsDistribution":0.5,"StockExDividendTradingDate":"2025-07-22","AnnouncementDate":"2025-07-01"}',6)`)
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"/instruments/2885?date=2025-08-11", false},
		{"/instruments/2885?date=2025-08-12", true},
		{"/instruments/2884?date=2026-12-04", true},
		{"/instruments/00940?date=2026-12-04", false},
	} {
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", tc.path, nil)
		if status != 200 || out["pine_split_history"] != tc.want {
			t.Fatalf("%s: %d %#v", tc.path, status, out["pine_split_history"])
		}
	}
	type factor struct {
		date  string
		price float64
	}
	for _, tc := range []struct {
		symbol, mode, from, end string
		want                    []factor
	}{
		// floor(1e6·1000/1030)/1e6 and floor(1e6·1000/1040)/1e6, as for the registered distributions.
		{"TWSE:2885", "default", "2024-11-01", "2026-12-04", []factor{{"2025-08-12", 0.970873}, {"2026-08-18", 0.961538}}},
		{"TWSE:2885", "default", "2025-08-12", "2026-08-17", nil},
		{"TWSE:2885", "default", "2026-01-02", "2026-08-18", []factor{{"2026-08-18", 0.961538}}},
		// 0.10000194 TWD is 10 shares per thousand.
		{"TWSE:2884", "default", "2024-11-01", "2026-12-04", []factor{{"2025-07-22", 0.990099}}},
		// ETFs and explicit modes are left as they were.
		{"TWSE:00940", "default", "2024-11-01", "2026-12-04", nil},
		{"TWSE:2885", "dividends", "2024-11-01", "2026-12-04", nil},
	} {
		path := fmt.Sprintf("/pine-adjustments/%s?mode=%s&from=%s&end=%s", tc.symbol, tc.mode, tc.from, tc.end)
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if tc.mode == "dividends" {
			// The dividend basis still asks for exchange coverage this fixture lacks.
			if status == 200 {
				for _, item := range out["items"].([]any) {
					if item.(map[string]any)["volume"] != 1.0 {
						t.Fatalf("%s: the dividend basis took a derived share factor: %#v", path, out)
					}
				}
			}
			continue
		}
		if status != 200 {
			t.Fatalf("%s: %d %#v", path, status, out)
		}
		items := out["items"].([]any)
		if len(items) != len(tc.want) {
			t.Fatalf("%s: %#v", path, items)
		}
		for i, want := range tc.want {
			item := items[i].(map[string]any)
			if item["date"] != want.date || item["price"] != want.price || item["volume"] != 1/want.price {
				t.Fatalf("%s: item %d = %#v, want %v", path, i, item, want)
			}
		}
	}
}
