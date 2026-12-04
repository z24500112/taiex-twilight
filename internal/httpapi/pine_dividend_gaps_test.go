package httpapi

import "testing"

// An ex-rights-and-dividend day the provider records only as a combined
// amount, with no dividend policy giving its cash (TSMC's 2009-07-15: FinMind
// has no 2009 policy), plots na on that bar; the other dividends keep their
// amounts instead of the whole history failing.
func TestPineDividendWithoutPolicyCashIsNa(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividendResult','2330','2009-07-15','r1','{"stock_id":"2330","stock_or_cache_dividend":"權息","stock_and_cache_dividend":3.26257}',1),
		('TaiwanStockDividendResult','2330','2010-07-06','r2','{"stock_id":"2330","stock_or_cache_dividend":"息","stock_and_cache_dividend":3}',1)`)
	status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TWSE_DLY:2330?function=dividends&field=gross&end=2026-11-26", nil)
	items, _ := body["items"].([]any)
	if status != 200 {
		t.Fatalf("dividends: %d %v", status, body)
	}
	// Ex-dates open at 09:00 in Taipei (the later bundled notices follow).
	values := map[float64]any{}
	for _, item := range items {
		point := item.(map[string]any)
		values[point["time"].(float64)] = point["value"]
	}
	if v, ok := values[1247619600000]; !ok || v != nil {
		t.Fatalf("2009-07-15 is not na: %v", items)
	}
	if values[1278378000000] != 3.0 {
		t.Fatalf("2010-07-06 is not 3: %v", items)
	}
}

// A stock dividend's split ratio is whole shares per thousand, rounded down,
// as TradingView states it: TSMC's 2007 distribution of 0.0199966992 TWD from
// earnings and 0.0299950488 TWD from capital surplus is 1004/1000 (251/250).
func TestPineStockDividendSplitPerThousand(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','2330','2007-06-16','p1','{"stock_id":"2330","StockExDividendTradingDate":"2007-06-08","AnnouncementDate":"2007-05-25","StockEarningsDistribution":0.0199966992,"StockStatutorySurplus":0.0299950488}',1)`)
	for field, want := range map[string]float64{"numerator": 251, "denominator": 250} {
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TWSE_DLY:2330?function=splits&field="+field+"&end=2026-11-26", nil)
		items, _ := body["items"].([]any)
		found := false
		for _, item := range items {
			point := item.(map[string]any)
			if point["time"] == float64(1181264400000) {
				found = point["value"] == want
			}
		}
		if status != 200 || !found {
			t.Fatalf("%s: %d %v", field, status, body)
		}
	}
}
