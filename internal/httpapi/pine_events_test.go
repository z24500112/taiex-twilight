package httpapi

import (
	"reflect"
	"testing"
	"time"
)

func TestPineDataRequestsUseEventEvidence(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','測試','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
			VALUES('2330','2020-03-31',100,1000,100000,'twse','fixture',1),
			      ('2330','2020-04-02',100,1000,100000,'twse','fixture',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividendResult','2330','2020-06-10','ex1','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":0.6}',1),
		('TaiwanStockDividendResult','2330','2020-07-01','ex2','{"stock_or_cache_dividend":"權息","stock_and_cache_dividend":98}',1),
		('TaiwanStockDividend','2330','2020-06-10','policy','{"CashExDividendTradingDate":"2020-07-01","AnnouncementDate":"2020-06-10","CashEarningsDistribution":1.25,"CashStatutorySurplus":0.25}',1),
		('TaiwanStockFinancialStatements','2330','2020-03-31','revenue','{"type":"Revenue","value":1700000}',2),
		('TaiwanStockFinancialStatements','2330','2019-12-31','revenue','{"type":"Revenue","value":100}',3);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision) VALUES
		('TaiwanStockFinancialStatements','2330','2020-03-31','revenue','2020-05-12T17:00:00+08','2020-05-13T09:00:00+08','https://mops.twse.com.tw/','{}',2),
		('TaiwanStockFinancialStatements','2330','2019-12-31','revenue','2020-03-12T17:00:00+08','2020-03-13T09:00:00+08','https://mops.twse.com.tw/','{}',2)`)
	query := func(params string, want int) []any {
		t.Helper()
		code, response := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+params, nil)
		if code != want {
			t.Fatalf("got %d, want %d: %v", code, want, response)
		}
		if code == 200 {
			return response["items"].([]any)
		}
		return nil
	}
	base := "TWSE:2330?function=dividends&field=gross&end="
	if items := query(base+"2020-06-09", 200); len(items) != 0 {
		t.Fatal("future ex-date appeared", items)
	}
	items := query(base+"2020-07-01", 200)
	if len(items) != 2 || items[0].(map[string]any)["value"] != 0.600000024 || items[1].(map[string]any)["value"] != 1.5 {
		t.Fatal("cash / mixed rights", items)
	}
	if delayed := query("TWSE_DLY:2330?function=dividends&field=gross&end=2020-07-01", 200); !reflect.DeepEqual(delayed, items) {
		t.Fatal("delayed symbol must resolve the same exchange notices", delayed)
	}
	dividend := items[0].(map[string]any)
	exOpen, _ := time.Parse(time.RFC3339, "2020-06-10T09:00:00+08:00")
	if dividend["openTime"] != float64(exOpen.UnixMilli()) || dividend["availableAt"] != dividend["openTime"] ||
		dividend["closeTime"] != float64(exOpen.Add(4*time.Hour+30*time.Minute).UnixMilli()) {
		t.Fatal("exchange ex-date session", dividend)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividendResult','2330',current_date+10,'scheduled','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":8}',1)`)
	if scheduled := query(base+"2099-01-01", 200); len(scheduled) != 4 {
		t.Fatal("scheduled future ex-date appeared as an observed event", scheduled)
	}
	if archived := query(base+"2021-09-16", 200); len(archived) != 4 ||
		archived[2].(map[string]any)["value"] != 2.5 || archived[3].(map[string]any)["value"] != 2.75 {
		t.Fatal("official historical dividend fallback", archived)
	}
	ref := "TWSE:2330?function=financial&field=TOTAL_REVENUE&period=FQ&end="
	if items := query(ref+"2020-05-12", 200); len(items) != 0 {
		t.Fatal("unpublished or unmatched revision used", items)
	}
	items = query(ref+"2020-05-13", 200)
	expectedTime, _ := time.Parse(time.RFC3339, "2020-03-31T04:00:00Z")
	if len(items) != 1 || items[0].(map[string]any)["value"] != 1700000. || items[0].(map[string]any)["time"] != float64(expectedTime.UnixMilli()) {
		t.Fatal("quarterly fiscal alignment", items)
	}
	if delayed := query("TWSE_DLY:2330?function=financial&field=TOTAL_REVENUE&period=FQ&end=2020-05-13", 200); !reflect.DeepEqual(delayed, items) {
		t.Fatal("delayed symbol must retain fiscal alignment", delayed)
	}
	query("TPEX:2330?function=dividends&field=gross&end=2020-07-01", 404)
	if points := query("TWSE:2330?function=financial&field=TOTAL_REVENUE&period=TTM&end=2020-07-01", 200); len(points) != 0 {
		t.Fatal("a single quarter cannot supply a trailing year", points)
	}
	// No share action follows these payouts, so their restated net amounts are na.
	net := query("TWSE:2330?function=dividends&field=net&end=2020-07-01", 200)
	if len(net) != 2 || net[0].(map[string]any)["value"] != nil || net[1].(map[string]any)["value"] != nil {
		t.Fatal("net dividends without a later share action", net)
	}
	// The only share action is the registered 2009 distribution of 5 per 1,000.
	if splits := query("TWSE:2330?function=splits&field=numerator&end=2020-07-01", 200); len(splits) != 1 ||
		splits[0].(map[string]any)["value"] != 201. || splits[0].(map[string]any)["time"] != 1247619600000. {
		t.Fatal("registered share action", splits)
	}
	for _, ticker := range []string{"TWSE:2330", "TWSE_DLY:2330"} {
		if points := query(ticker+"?function=earnings&field=actual&end=2020-07-01", 200); len(points) != 0 {
			t.Fatal("actual earnings outside the recorded period must stay empty", points)
		}
	}
	query("TWD?function=currency_rate&field=USD&end=2020-07-01", 422)
	query("TW?function=economic&field=GDP&end=2020-07-01", 422)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3324','半年報','tpex','stock');
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
			VALUES('3324','2020-07-01',20,1000,20000,'tpex','fixture',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		  ('TaiwanStockFinancialStatements','2330','2020-03-31','eps','{"type":"EPS","value":0}',1),
		  ('TaiwanStockFinancialStatements','3324','2020-06-30','eps','{"type":"EPS","value":4}',1);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		  SELECT dataset,symbol,date,record_key,date+interval '1 month',date+interval '1 month','https://mops.twse.com.tw/','{}',revision
		  FROM dataset_records WHERE record_key='eps'`)
	eps := "?function=financial&field=EARNINGS_PER_SHARE_BASIC&period=FQ&end=2020-12-01"
	if points := query("TWSE:2330"+eps, 200); len(points) != 1 || points[0].(map[string]any)["value"] != 0.0 {
		t.Fatal("reported basic EPS of zero must survive", points)
	}
	if points := query("TPEX:3324"+eps, 200); len(points) != 0 {
		t.Fatal("half-year EPS cannot be a single quarter", points)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockBalanceSheet','2330','2020-03-31',key,jsonb_build_object('type',key,'value',amount),1
		FROM unnest(ARRAY['CashAndCashEquivalents','CurrentAssets','CurrentLiabilities','NoncurrentAssets','NoncurrentLiabilities','Inventories','Equity','DeferredTaxAssets','Inventories_per']) WITH ORDINALITY t(key,amount);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,date+interval '1 month',date+interval '1 month','https://mops.twse.com.tw/','{}',revision
		FROM dataset_records WHERE dataset='TaiwanStockBalanceSheet'`)
	fields := []string{"CASH_N_EQUIVALENTS", "TOTAL_CURRENT_ASSETS", "TOTAL_CURRENT_LIABILITIES", "TOTAL_NON_CURRENT_ASSETS", "TOTAL_NON_CURRENT_LIABILITIES", "TOTAL_INVENTORY", "TOTAL_EQUITY", "DEFERRED_TAX_ASSESTS"}
	for i, field := range fields {
		points := query("TWSE:2330?function=financial&period=FQ&end=2020-12-01&field="+field, 200)
		if len(points) != 1 || points[0].(map[string]any)["value"] != float64(i+1) {
			t.Fatal("wrong balance-sheet metric", field, points)
		}
	}
}
