package httpapi

import (
	"fmt"
	"math"
	"strings"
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
		{"/instruments/9999?date=2026-12-04", true}, // the exchange may tell its price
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
		// A rights issue without a subscription price is left out when the
		// exchange has no prices of its day.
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

// The factors of TradingView's adjustment.splits and adjustment.dividends for
// these days, read on 2026-12-28 from the close before each over the raw one.
// Those of a stock dividend and a rights issue differ from the site's in the
// last decimal.
func TestPineExplicitBasesConfirmShareTerms(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('9917','中保科','twse','stock'),('8048','德勝','tpex','stock'),('1711','永光','twse','stock'),('8074','鉅橡','tpex','stock'),
		('1727','中華化','twse','stock'),('5284','jpp-KY','twse','stock'),('8021','尖點','twse','stock'),('3713','新晶投控','tpex','stock'),('1312','國喬','twse','stock');
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		SELECT symbol,dataset,'2026-01-01','2026-12-28','test','fetched',1 FROM instruments,
			unnest(ARRAY['TaiwanStockSplitPrice','TaiwanStockParValueChange','TaiwanStockDividendResult']) dataset;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','9917','2026-09-07','0','{"StockEarningsDistribution":0.5,"StockExDividendTradingDate":"2026-08-31","AnnouncementDate":"2026-08-10"}',1),
		('TaiwanStockDividendResult','9917','2026-08-31','0','{"stock_or_cache_dividend":"權","stock_and_cache_dividend":5.285715,"before_price":111}',1),
		('TaiwanStockDividend','8048','2026-07-29','0','{"StockEarningsDistribution":0.3,"StockExDividendTradingDate":"2026-07-23","CashEarningsDistribution":2,"CashExDividendTradingDate":"2026-07-23","AnnouncementDate":"2026-07-02"}',1),
		('TaiwanStockDividendResult','8048','2026-07-23','0','{"stock_or_cache_dividend":"除權息","stock_and_cache_dividend":3.601941,"before_price":57}',1),
		('TaiwanStockDividend','1711','2026-10-26','0','{"CashIncreaseSubscriptionRate":7.302571874,"CashIncreaseSubscriptionpRrice":34,"StockExDividendTradingDate":"2026-10-20","AnnouncementDate":"2026-10-13"}',1),
		('TaiwanStockDividendResult','1711','2026-10-20','0','{"stock_or_cache_dividend":"權","stock_and_cache_dividend":0.890838,"before_price":44.65}',1),
		('TaiwanStockDividend','8074','2026-05-12','0','{"CashIncreaseSubscriptionRate":5.5573074,"CashIncreaseSubscriptionpRrice":50,"StockExDividendTradingDate":"2026-05-06","CashEarningsDistribution":1.1,"CashExDividendTradingDate":"2026-05-06","AnnouncementDate":"2026-04-28"}',1),
		('TaiwanStockDividendResult','8074','2026-05-06','0','{"stock_or_cache_dividend":"除權息","stock_and_cache_dividend":3.969808,"before_price":92.7}',1),
		('TaiwanStockDividend','1727','2026-10-19','0','{"CashIncreaseSubscriptionRate":8.623682261,"CashIncreaseSubscriptionpRrice":81,"StockExDividendTradingDate":"2026-10-13","AnnouncementDate":"2026-10-05"}',1),
		('TaiwanStockDividend','1727','2026-12-28','0','{"CashIncreaseSubscriptionRate":8.623682261,"CashIncreaseSubscriptionpRrice":48,"StockExDividendTradingDate":"2026-12-22","AnnouncementDate":"2026-12-15"}',1),
		('TaiwanStockDividendResult','1727','2026-10-13','0','{"stock_or_cache_dividend":"權","stock_and_cache_dividend":2.189402,"before_price":103.5}',1),
		('TaiwanStockDividendResult','1727','2026-12-22','0','{"stock_or_cache_dividend":"權","stock_and_cache_dividend":1.401218,"before_price":62.4}',1),
		('TaiwanStockDividend','5284','2026-07-15','0','{"CashIncreaseSubscriptionRate":3.403117213,"CashIncreaseSubscriptionpRrice":260,"StockExDividendTradingDate":"2026-07-09","CashEarningsDistribution":5,"CashExDividendTradingDate":"2026-07-09","AnnouncementDate":"2026-07-02"}',1),
		('TaiwanStockDividend','5284','2026-08-31','0','{"CashIncreaseSubscriptionRate":3.403117213,"CashIncreaseSubscriptionpRrice":250,"StockExDividendTradingDate":"2026-08-25","AnnouncementDate":"2026-08-18"}',1),
		('TaiwanStockDividendResult','5284','2026-07-09','0','{"stock_or_cache_dividend":"權息","stock_and_cache_dividend":8.182653,"before_price":343}',1),
		('TaiwanStockDividend','8021','2026-01-19','0','{"CashIncreaseSubscriptionRate":1.584033315,"CashIncreaseSubscriptionpRrice":0,"StockExDividendTradingDate":"2026-01-13","AnnouncementDate":"2025-12-26"}',1),
		('TaiwanStockDividendResult','8021','2026-01-13','0','{"stock_or_cache_dividend":"權","stock_and_cache_dividend":1.882207,"before_price":218}',1),
		('TaiwanStockDividend','1312','2026-06-17','0','{"CashIncreaseSubscriptionRate":28.403535073,"CashIncreaseSubscriptionpRrice":14,"StockExDividendTradingDate":"2026-06-11","AnnouncementDate":"2026-06-04"}',1),
		('TaiwanStockDividendResult','1312','2026-06-11','0','{"stock_or_cache_dividend":"權","stock_and_cache_dividend":-0.209613,"before_price":13.2}',1),
		('TaiwanStockDividend','3713','2026-07-24','0','{"CashIncreaseSubscriptionRate":9.604302728,"CashIncreaseSubscriptionpRrice":18,"StockExDividendTradingDate":"2026-07-18","AnnouncementDate":"2026-07-08"}',1),
		('TaiwanStockDividendResult','3713','2026-07-18','0','{"stock_or_cache_dividend":"除權","stock_and_cache_dividend":0.05676,"before_price":20.5}',1);
		INSERT INTO prices(symbol,date,open,close,market,source,revision) VALUES
		('9917','2026-08-28',111,111,'twse','test',1),('8048','2026-07-22',57,57,'tpex','test',1),('1711','2026-10-19',44.65,44.65,'twse','test',1),
		('8074','2026-05-05',92.7,92.7,'tpex','test',1),('1727','2026-10-12',103.5,103.5,'twse','test',1),('1727','2026-12-21',62.4,62.4,'twse','test',1),
		('5284','2026-07-08',343,343,'twse','test',1),('5284','2026-08-24',300,300,'twse','test',1),('8021','2026-01-12',218,218,'twse','test',1),('3713','2026-07-17',20.5,20.5,'tpex','test',1),('1312','2026-06-10',13.2,13.2,'twse','test',1);
		UPDATE dataset_records SET fetched_at=date`)
	type factor struct {
		date        string
		price, cash float64
	}
	for _, tc := range []struct {
		symbol, end       string
		splits, dividends []factor
		problem           string
	}{
		{symbol: "TWSE:9917", splits: []factor{{"2026-08-31", .952381, 0}}, dividends: []factor{{"2026-08-31", .952381, 0}}},
		{symbol: "TPEX:8048", splits: []factor{{"2026-07-23", .970874, 0}}, dividends: []factor{{"2026-07-23", .970874 * .96491228, .96491228}}},
		{symbol: "TWSE:1711", splits: []factor{{"2026-10-20", .983767, 0}}, dividends: []factor{{"2026-10-20", .983767, 0}}},
		{symbol: "TPEX:8074", splits: []factor{{"2026-05-06", .975749, 0}}, dividends: []factor{{"2026-05-06", .975749 * .98813376, .98813376}}},
		// The rights of 2026-10-13 count until they are announced again.
		{symbol: "TWSE:1727", end: "2026-12-14", splits: []factor{{"2026-10-13", .982741, 0}}, dividends: []factor{{"2026-10-13", .982741, 0}}},
		{symbol: "TWSE:1727", end: "2026-12-15", splits: []factor{}, dividends: []factor{}},
		{symbol: "TWSE:1727", splits: []factor{{"2026-12-22", .981679, 0}}, dividends: []factor{{"2026-12-22", .981679, 0}}},
		// A cash dividend of the day stays.
		{symbol: "TWSE:5284", end: "2026-08-18", splits: []factor{}, dividends: []factor{{"2026-07-09", .98542274, 0}}},
		// No subscription price: the exchange's prices give 127 TWD.
		{symbol: "TWSE:8021", splits: []factor{{"2026-01-13", .993491, 0}}, dividends: []factor{{"2026-01-13", .993491, 0}}},
		// A price above the last close.
		{symbol: "TWSE:1312", splits: []factor{}, dividends: []factor{}},
		// Terms that are not the exchange's.
		{symbol: "TPEX:3713", splits: []factor{{"2026-07-18", .989314, 0}}, problem: "2026-07-18"},
	} {
		if tc.end == "" {
			tc.end = "2026-12-28"
		}
		for _, mode := range []string{"default", "splits", "dividends"} {
			path := fmt.Sprintf("/pine-adjustments/%s?mode=%s&from=2026-01-02&end=%s", tc.symbol, mode, tc.end)
			status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
			if tc.problem != "" && mode != "default" {
				if message, _ := out["error"].(string); status != 422 || !strings.Contains(message, "除權事件缺少可核對的股份與認購條件 · "+tc.problem) {
					t.Fatalf("%s: %d %#v", path, status, out)
				}
				continue
			}
			want := tc.splits
			if mode == "dividends" {
				want = tc.dividends
			}
			items, _ := out["items"].([]any)
			if status != 200 || len(items) != len(want) {
				t.Fatalf("%s: %d %#v, want %v", path, status, out, want)
			}
			for i, w := range want {
				item := items[i].(map[string]any)
				cash, _ := item["cash_price"].(float64)
				if item["date"] != w.date || math.Abs(item["price"].(float64)-w.price) > 1e-9 || math.Abs(cash-w.cash) > 1e-12 {
					t.Fatalf("%s: item %d = %#v, want %v", path, i, item, w)
				}
			}
		}
	}
}

// The exchange's values are of its results of 2021 to 2026.
func TestPineShareTermsAgreeWithTheExchange(t *testing.T) {
	for _, tc := range []struct {
		name          string
		terms         pineShareTerms
		before, value float64
		want          bool
	}{
		{"8473, free shares and cash", pineShareTerms{Free: .105929433, Cash: .78234504}, 45.5, 5.065544, true},
		{"5314 at NT$0.5", pineShareTerms{Free: 3.157029361}, 61.3, 46.553894, true},
		{"2614, free and paid shares and cash", pineShareTerms{Free: .08, Paid: .30556282065, Issue: 12.8, Cash: .4}, 19.1, 2.964737, true},
		{"1312, a price above the close", pineShareTerms{Paid: .28403535073, Issue: 14}, 13.2, -.209613, true},
		{"5213, a price at the close", pineShareTerms{Paid: .07558154233, Issue: 37.45}, 37.45, 0, true},
		{"2363, the free shares stated twice", pineShareTerms{Free: .1, Paid: .1, Cash: .8}, 23.7, 2.881818, true},
		{"3713, other terms", pineShareTerms{Paid: .09604302728, Issue: 18}, 20.5, .05676, false},
		{"8473 without its cash", pineShareTerms{Free: .105929433}, 45.5, 5.065544, false},
		{"8021 without a price", pineShareTerms{Paid: .01584033315}, 218, 1.882207, false},
		{"no terms", pineShareTerms{}, 30.05, 1.155769, false},
	} {
		if got := tc.terms.exchangeAgrees(tc.before, tc.value); got != tc.want {
			t.Errorf("%s: %v", tc.name, got)
		}
	}
}

// The price of a rights issue without one is read off the exchange's prices;
// TradingView's factors of 2026-12-28 give the same for 1316, 2543 and 3522.
func TestPineSubscriptionPriceOfTheExchange(t *testing.T) {
	at := func(v float64) *float64 { return &v }
	for _, tc := range []struct {
		name          string
		terms         pineShareTerms
		before, taken *float64
		want          float64
	}{
		{"1316", pineShareTerms{Paid: .16195151394}, at(14.7), at(.479488), 12},
		{"2543", pineShareTerms{Paid: .0624956808}, at(67.2), at(.699956), 58.1},
		{"3522", pineShareTerms{Paid: .19025827906}, at(17.9), at(.461112), 15.5},
		{"4130", pineShareTerms{Paid: .15164764507}, at(36.8), at(1.480067), 28},
		{"2614 with free shares and cash", pineShareTerms{Free: .08, Paid: .30556282065, Cash: .4}, at(19.1), at(2.964737), 12.8},
		{"1256, whose part is 90 %", pineShareTerms{Paid: .05132651107}, at(174), at(1.564625), 0},
		{"2363, the free shares stated twice", pineShareTerms{Free: .1, Paid: .1, Cash: .8}, at(23.7), at(2.881818), 0},
		{"a stated price", pineShareTerms{Paid: .1, Issue: 34}, at(44.65), at(.890838), 34},
		{"no prices", pineShareTerms{Paid: .1}, nil, nil, 0},
		{"no subscription", pineShareTerms{Free: .05}, at(111), at(5.285715), 0},
	} {
		if got := tc.terms.subscriptionPrice(tc.before, tc.taken); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
