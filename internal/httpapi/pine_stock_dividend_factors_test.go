package httpapi

import (
	"fmt"
	"testing"
)

// Yuanta (2885) has no registered share action. TradingView's Pine Screener
// read its closes divided by 1.03 before 2025-08-12 and by 1.04 before
// 2026-08-18 (testdata/pine-tv-taiwan-v6-screener-prices-20261207): the
// default basis adjusts the stock dividends of the dividend policy, and its
// rights issues (testdata/pine-tv-taiwan-v6-screener-rights-terms-20261207).
func TestPineDefaultBasisAdjustsStockDividends(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('2885','元大金','twse','stock'),('2884','玉山金','twse','stock'),('00940','元大台灣價值高息','twse','etf'),
		('3037','欣興','twse','stock'),('2614','東森','twse','stock'),('9999','測試','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','2885','2025-07-07','cash','{"CashEarningsDistribution":1.55,"CashExDividendTradingDate":"2025-07-01","StockEarningsDistribution":0,"StockExDividendTradingDate":"","AnnouncementDate":"2025-06-16"}',1),
		('TaiwanStockDividend','2885','2025-08-18','stock','{"StockEarningsDistribution":0.3,"StockStatutorySurplus":0,"StockExDividendTradingDate":"2025-08-12","AnnouncementDate":"2025-07-28","AnnouncementTime":"16:21:09"}',2),
		('TaiwanStockDividend','2885','2026-08-24','draft','{"StockEarningsDistribution":0.5,"StockExDividendTradingDate":"2026-08-18","AnnouncementDate":"2026-07-01","AnnouncementTime":"09:00:00"}',3),
		('TaiwanStockDividend','2885','2026-08-24','stock','{"StockEarningsDistribution":0.4,"StockExDividendTradingDate":"2026-08-18","AnnouncementDate":"2026-08-03","AnnouncementTime":"09:10:49"}',4),
		('TaiwanStockDividend','2884','2025-07-28','stock','{"StockEarningsDistribution":0.10015129,"StockExDividendTradingDate":"2025-07-22","AnnouncementDate":"2025-07-01"}',5),
		('TaiwanStockDividend','00940','2025-07-28','stock','{"StockEarningsDistribution":0.5,"StockExDividendTradingDate":"2025-07-22","AnnouncementDate":"2025-07-01"}',6),
		('TaiwanStockDividend','3037','2025-11-22','rights','{"CashIncreaseSubscriptionRate":2.255491341,"CashIncreaseSubscriptionpRrice":116,"StockEarningsDistribution":0,"StockStatutorySurplus":0,"StockExDividendTradingDate":"2025-11-14","AnnouncementDate":"2025-11-07"}',7),
		('TaiwanStockDividend','2614','2026-10-12','rights','{"CashIncreaseSubscriptionRate":30.556282065,"CashIncreaseSubscriptionpRrice":12.8,"StockEarningsDistribution":0.8,"StockStatutorySurplus":0,"CashEarningsDistribution":0.4,"CashExDividendTradingDate":"2026-10-06","StockExDividendTradingDate":"2026-10-06","AnnouncementDate":"2026-09-25"}',8),
		('TaiwanStockDividend','9999','2026-03-10','rights','{"CashIncreaseSubscriptionRate":5,"CashIncreaseSubscriptionpRrice":0,"StockExDividendTradingDate":"2026-03-02","AnnouncementDate":"2026-02-20"}',9);
		INSERT INTO prices(symbol,date,close,market,source,revision) VALUES
		('3037','2025-11-12',167.5,'twse','test',1),('3037','2025-11-13',178.5,'twse','test',1),('3037','2025-11-14',171.5,'twse','test',1),
		('2614','2026-10-02',18.9,'twse','test',1),('2614','2026-10-05',19.1,'twse','test',1)`)
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"/instruments/2885?date=2025-08-11", false},
		{"/instruments/2885?date=2025-08-12", true},
		{"/instruments/2884?date=2026-12-04", true},
		{"/instruments/00940?date=2026-12-04", false},
		{"/instruments/3037?date=2025-11-13", false},
		{"/instruments/3037?date=2025-11-14", true},
		{"/instruments/9999?date=2026-12-04", false},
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
		// 1000/1030 and 1000/1040 rounded to six decimals, where the
		// registered distributions truncate 0.97087379 to 0.970873.
		{"TWSE:2885", "default", "2024-11-01", "2026-12-04", []factor{{"2025-08-12", 0.970874}, {"2026-08-18", 0.961538}}},
		{"TWSE:2885", "default", "2025-08-12", "2026-08-17", nil},
		{"TWSE:2885", "default", "2026-01-02", "2026-08-18", []factor{{"2026-08-18", 0.961538}}},
		// 0.10015129 TWD is 10.015129 shares per thousand: TradingView's 1.010015.
		{"TWSE:2884", "default", "2024-11-01", "2026-12-04", []factor{{"2025-07-22", 0.990084}}},
		// Unimicron's rights issue of 2025-11-14 (2.255491341 shares per hundred
		// at 116 TWD) from the last close before it, 178.5: TradingView's 1.007783.
		{"TWSE:3037", "default", "2024-11-01", "2026-12-04", []factor{{"2025-11-14", 0.992277}}},
		// Eastern Media's stock dividend and rights issue of the same day
		// compound: TradingView's 1.17035.
		{"TWSE:2614", "default", "2024-11-01", "2026-12-04", []factor{{"2026-10-06", 0.925926 * 0.922801}}},
		// A rights issue without a subscription price is left out.
		{"TWSE:9999", "default", "2024-11-01", "2026-12-04", nil},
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
