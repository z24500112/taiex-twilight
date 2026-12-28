package httpapi

import (
	"fmt"
	"strings"
	"testing"
)

func TestPineEquityActionFollowupWindow(t *testing.T) {
	for _, tc := range []struct {
		symbol, from, end string
		covered           bool
	}{
		{"TWSE:3321", "2021-08-02", "2026-12-02", true},
		{"TWSE:3321", "2021-08-02", "2026-12-03", false},
		{"TWSE:3321", "2021-08-01", "2026-12-02", false},
		{"TPEX:8084", "2024-06-01", "2026-11-25", false},
	} {
		if _, covered := pineEquityHistoryWindow(tc.symbol, tc.from, tc.end); covered != tc.covered {
			t.Errorf("coverage for %s %s through %s = %t", tc.symbol, tc.from, tc.end, covered)
		}
	}
}

func TestPinePriceGridReferenceAtAnalysisDate(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('00662','富邦NASDAQ','twse','etf'),('6488','環球晶','tpex','stock');
		INSERT INTO prices(symbol,date,close,market,source,revision) VALUES
		('00662','2026-11-10',117.8,'twse','test',1),
		('00662','2026-11-17',24,'twse','test',2),
		('6488','2026-11-23',460.5,'tpex','test',1),
		('6488','2026-11-24',506,'tpex','test',2);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockPriceLimit','00662','2026-11-17','previous','{"reference_price":117.8}',1),
		('TaiwanStockPriceLimit','00662','2026-11-17','current','{"reference_price":23.56}',2),
		('TaiwanStockPriceLimit','00662','2026-11-17','unusable','{"reference_price":0}',3),
		('TaiwanStockPriceLimit','6488','2026-11-24','','{"reference_price":"bad"}',1),
		('TaiwanStockPriceLimit','6488','2026-11-25','','{"reference_price":506}',2)`)
	for _, tc := range []struct {
		symbol, date string
		want         any
	}{
		{"00662", "2026-11-10", nil},
		{"00662", "2026-11-16", 117.8},
		{"00662", "2026-11-17", 23.56},
		{"00662", "2026-11-18", 24.0},
		{"6488", "2026-11-24", 460.5},
		{"6488", "2026-11-25", 506.0},
	} {
		path := fmt.Sprintf("/instruments/%s?date=%s", tc.symbol, tc.date)
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != 200 || out["pine_reference_price"] != tc.want {
			t.Fatalf("%s: %d %#v", path, status, out)
		}
	}
}

func TestPineDefaultSplitBasisAndExchangeCoverage(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('0050','台灣50','twse','etf'),('0056','元大高股息','twse','etf'),
		('00662','富邦NASDAQ','twse','etf'),('2330','台積電','twse','stock')`)
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"/instruments/0050?date=2025-06-17", false},
		{"/instruments/0050?date=2025-06-18", true},
		{"/instruments/00662?date=2026-11-24", true},
		// The exchange's 2009 free-share distribution, which FinMind lacks.
		{"/instruments/2330?date=2009-07-14", false},
		{"/instruments/2330?date=2009-07-15", true},
	} {
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", tc.path, nil)
		if status != 200 || out["pine_split_history"] != tc.want {
			t.Fatalf("%s: %d %#v", tc.path, status, out)
		}
	}
	for _, tc := range []struct {
		symbol, mode, from, end, effective string
		status                             int
		volume                             float64
	}{
		{"0050", "default", "2021-08-02", "2025-06-17", "", 200, 0},
		{"0050", "default", "2021-08-02", "2025-06-18", "2025-06-18", 200, 4},
		{"0050", "splits", "2021-08-02", "2026-11-24", "2025-06-18", 200, 4},
		{"00662", "splits", "2021-08-02", "2026-11-24", "2026-11-17", 200, 5},
		{"0050", "splits", "2021-06-29", "2026-11-24", "", 422, 0},
		{"2330", "splits", "2021-08-02", "2026-11-24", "", 422, 0},
	} {
		path := fmt.Sprintf("/pine-adjustments/TWSE:%s?mode=%s&from=%s&end=%s", tc.symbol, tc.mode, tc.from, tc.end)
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != tc.status {
			t.Fatalf("%s: %d %#v", path, status, out)
		}
		if status != 200 {
			continue
		}
		items := out["items"].([]any)
		if tc.effective == "" {
			if len(items) != 0 {
				t.Fatalf("%s: premature adjustment %#v", path, items)
			}
			continue
		}
		if len(items) != 1 {
			t.Fatalf("%s: %#v", path, items)
		}
		item := items[0].(map[string]any)
		if item["date"] != tc.effective || item["volume"] != tc.volume || item["price"] != 1/tc.volume {
			t.Fatalf("%s: %#v", path, item)
		}
	}
	for _, tc := range []struct {
		code, end string
		wantCount int
	}{
		{"0056", "2026-11-24", 0},
		{"00662", "2026-11-10", 0},
		{"00662", "2026-11-11", 1},
		{"00662", "2026-11-24", 1},
	} {
		path := fmt.Sprintf("/pine-data/TWSE_DLY:%s?function=splits&field=numerator&end=%s", tc.code, tc.end)
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		items, _ := out["items"].([]any)
		if status != 200 || len(items) != tc.wantCount {
			t.Fatalf("%s: %d %#v", path, status, out)
		}
		if len(items) > 0 {
			event := items[0].(map[string]any)
			if event["time"] != float64(1794358800000) || event["value"] != 5.0 {
				t.Fatalf("wrong date of the split observation: %v", event)
			}
		}
	}
}

func TestPineSplitNoticesAndCashFactorsAsOfCutoff(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('0050','台灣50','twse','etf');
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows) VALUES
		  ('','TaiwanStockSplitPrice','2025-06-01','2025-07-31','finmind','fetched',2),
		  ('','TaiwanStockParValueChange','2025-06-01','2025-07-31','finmind','fetched',3),
		  ('0050','TaiwanStockDividendResult','2025-06-01','2025-07-31','finmind','fetched',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at) VALUES
		  ('TaiwanStockSplitPrice','0050','2025-06-18','','{"before_price":188.65,"after_price":47.16}',1,'2025-06-18'),
		  ('TaiwanStockDividendResult','0050','2025-07-21','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":0.36,"before_price":51.45}',2,'2025-07-23');`)
	get := func(path string, status int) []any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != status {
			t.Fatalf("%s: %d %#v", path, code, out)
		}
		items, _ := out["items"].([]any)
		return items
	}
	url := "/pine-adjustments/TWSE:0050?from=2025-06-02&mode="
	value := get("/pine-data/TWSE:0050?function=splits&field=numerator&end=2025-06-18", 200)
	if len(value) != 1 || value[0].(map[string]any)["value"] != 4.0 {
		t.Fatal(value)
	}
	if got := get(url+"splits&end=2025-06-17", 200); len(got) != 0 {
		t.Fatal("applied before first post-split session", got)
	}
	split := get(url+"splits&end=2025-06-18", 200)
	if len(split) != 1 || split[0].(map[string]any)["price"] != 0.25 || split[0].(map[string]any)["volume"] != 4.0 {
		t.Fatal(split)
	}
	// This revision was first archived on the 23rd and has no earlier publication evidence.
	get(url+"dividends&end=2025-07-21", 422)
	divs := get(url+"dividends&end=2025-07-24", 200)
	if len(divs) != 2 || divs[1].(map[string]any)["price"] != 0.99300292 || divs[1].(map[string]any)["volume"] != 1.0 {
		t.Fatal(divs)
	}
	// A split without a notice is read off the exchange's prices, for the
	// adjusted prices as for request.splits, also after the notices of the issue.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockSplitPrice','0050','2025-07-25','','{"before_price":214.75,"after_price":26.84}',3)`)
	for _, mode := range []string{"splits", "default"} {
		got := get(url+mode+"&end=2025-07-25", 200)
		if len(got) != 2 || got[1].(map[string]any)["price"] != .125 || got[1].(map[string]any)["volume"] != 8.0 {
			t.Fatal(mode, got)
		}
	}
	if got := get("/pine-data/TWSE:0050?function=splits&field=numerator&end=2025-07-25", 200); len(got) != 2 || got[1].(map[string]any)["value"] != 8.0 {
		t.Fatal(got)
	}
	if got := get(url+"splits&end=2025-07-24", 200); len(got) != 1 {
		t.Fatal("applied before its day", got)
	}
	// Prices that give no ratio of small numbers still tell nothing.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockSplitPrice','0050','2025-07-28','','{"before_price":100,"after_price":30}',4)`)
	get(url+"splits&end=2025-07-28", 422)
	get(url+"default&end=2025-07-28", 422)
	get("/pine-data/TWSE:0050?function=splits&field=denominator&end=2025-07-28", 422)
	get(url+"dividends&end=2025-08-07", 422)
}

func TestPineAdjustmentRevisionsUseOriginalEffectiveDay(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock');
		INSERT INTO pine_data_series(function_name,symbol,field,unit,source,revision)
		VALUES('splits','TWSE:2330','numerator','ratio','test',2),('splits','TWSE:2330','denominator','ratio','test',1);
		INSERT INTO pine_observations(series_id,effective_ms,available_ms,revision,value) SELECT id,1609459200000,1609459200000,1,
		CASE field WHEN 'numerator' THEN 5 ELSE 2 END FROM pine_data_series;
		INSERT INTO pine_observations(series_id,effective_ms,available_ms,revision,value) SELECT id,1609459200000,1609718400000,2,6
		FROM pine_data_series WHERE field='numerator'`)
	for _, tc := range []struct {
		end    string
		volume float64
	}{{"2021-01-03", 2.5}, {"2021-01-04", 3}} {
		path := fmt.Sprintf("/pine-adjustments/TWSE:2330?from=2020-12-31&mode=splits&end=%s", tc.end)
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(code, out)
		}
		items := out["items"].([]any)
		if len(items) != 1 {
			t.Fatal(items)
		}
		item := items[0].(map[string]any)
		if item["volume"] != tc.volume || item["date"] != "2021-01-01" {
			t.Fatal(item)
		}
	}
}

// A range the provider answered without rows counts as a range without
// corporate actions for a price-limited stock whose opening gaps beyond the
// daily limit all fall on recorded actions; an emerging stock still needs a
// fetch. Splits include stock dividends, so the ex-rights results need the
// same evidence as splits and par value changes.
func TestPineExplicitAdjustmentsReadEmptyAnswers(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock'),('7799','興櫃股','emerging','stock');
		INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		SELECT '',d,s,e,'finmind',st,0 FROM unnest(ARRAY['TaiwanStockSplitPrice','TaiwanStockParValueChange','TaiwanStockDividendResult']) d
		CROSS JOIN (VALUES (date '2021-08-01',date '2021-12-31','fetched'),(date '2022-01-01',date '2022-03-31','no_data')) v(s,e,st);
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision)
		SELECT s,d::date,100,101,99,100,m,'test',1 FROM (VALUES ('2330','twse'),('7799','emerging')) x(s,m)
		CROSS JOIN generate_series(date '2021-08-02',date '2022-03-31',interval '1 day') d`)
	get := func(symbol string) (int, map[string]any) {
		return otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-adjustments/"+symbol+"?mode=splits&from=2021-08-02&end=2022-03-31", nil)
	}
	if status, out := get("TWSE:2330"); status != 200 {
		t.Fatalf("empty answers without gaps: %d %#v", status, out)
	}
	f.sql(t, `UPDATE prices SET open=25,high=25,low=25,close=25 WHERE symbol='2330' AND date>='2022-02-14'`)
	if status, out := get("TWSE:2330"); status != 422 || !strings.Contains(fmt.Sprint(out["error"]), "2022-02-14") {
		t.Fatalf("unexplained gap: %d %#v", status, out)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES('TaiwanStockDividendResult','2330','2022-02-14','r','{"stock_id":"2330","stock_or_cache_dividend":"除息"}',1)`)
	if status, out := get("TWSE:2330"); status != 200 {
		t.Fatalf("gap on a recorded action: %d %#v", status, out)
	}
	if status, out := get("TPEX:7799"); status != 422 {
		t.Fatalf("emerging stock: %d %#v", status, out)
	}
	// A fifth less at the opening is no split. It can be a dividend, unless the
	// stock was listed that day or went ex-dividend on the closed day before.
	f.sql(t, `UPDATE prices SET open=20 WHERE symbol='2330' AND date='2022-03-01'`)
	if status, out := get("TWSE:2330"); status != 422 || !strings.Contains(fmt.Sprint(out["error"]), "TaiwanStockDividendResult 在") || !strings.Contains(fmt.Sprint(out["error"]), "2022-03-01") {
		t.Fatalf("unexplained dividend: %d %#v", status, out)
	}
	f.sql(t, `INSERT INTO market_periods(symbol,market,from_date,to_date,source) VALUES
		('2330','emerging','1900-01-01','2022-02-28','test'),('2330','twse','2022-03-01',NULL,'test')`)
	if status, out := get("TWSE:2330"); status != 200 {
		t.Fatalf("first day of a listing: %d %#v", status, out)
	}
	f.sql(t, `DELETE FROM market_periods; DELETE FROM prices WHERE symbol='2330' AND date='2022-02-28'`)
	if status, out := get("TWSE:2330"); status != 422 {
		t.Fatalf("unexplained dividend after a closed day: %d %#v", status, out)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES('TaiwanStockDividendResult','2330','2022-02-28','r','{"stock_id":"2330","stock_or_cache_dividend":"除息"}',1)`)
	if status, out := get("TWSE:2330"); status != 200 {
		t.Fatalf("dividend of a closed day: %d %#v", status, out)
	}
	f.sql(t, `DELETE FROM dataset_records WHERE date='2022-02-28'; UPDATE prices SET open=25 WHERE symbol='2330' AND date='2022-03-01'`)
	// The actions of the last days are not read yet: they count until one of
	// them was announced as an ex-date, and for a week at most.
	upTo := func(symbol, mode, from, end string, want int, says string) []any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-adjustments/"+symbol+"?mode="+mode+"&from="+from+"&end="+end, nil)
		if status != want || !strings.Contains(fmt.Sprint(out["error"]), says) {
			t.Fatalf("%s %s to %s: %d %#v", symbol, mode, end, status, out)
		}
		items, _ := out["items"].([]any)
		return items
	}
	for _, mode := range []string{"splits", "dividends"} {
		upTo("TWSE:2330", mode, "2022-02-15", "2022-04-01", 200, "")
		upTo("TWSE:2330", mode, "2022-04-01", "2022-04-04", 200, "")
		upTo("TWSE:2330", mode, "2022-02-15", "2022-04-08", 422, "涵蓋證據")
		upTo("TPEX:7799", mode, "2022-02-15", "2022-04-01", 422, "涵蓋證據")
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','2330','2022-04-05','r','{"CashExDividendTradingDate":"2022-04-05","CashEarningsDistribution":2.75,"CashStatutorySurplus":0,"StockExDividendTradingDate":"","StockEarningsDistribution":0}',1),
		('TaiwanStockDividend','2330','2022-04-04','z','{"CashExDividendTradingDate":"","CashEarningsDistribution":0,"StockExDividendTradingDate":"2022-04-04","StockEarningsDistribution":0}',1)`)
	upTo("TWSE:2330", "dividends", "2022-02-15", "2022-04-04", 200, "")
	upTo("TWSE:2330", "dividends", "2022-02-15", "2022-04-05", 422, "已公告 2022-04-05 除權息")

	// A fund can be without a daily limit; its distributions are in both lists.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('0056','高股息','twse','etf');
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision)
		SELECT '0056',d::date,CASE WHEN d='2022-01-20' THEN 118 ELSE 100 END,120,99,100,'twse','test',1 FROM generate_series(date '2021-08-02',date '2022-04-08',interval '1 day') d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at) VALUES
		('TaiwanStockDividend','0056','2022-01-18','r','{"CashExDividendTradingDate":"2022-01-18","CashEarningsDistribution":2,"CashStatutorySurplus":0}',1,'2022-01-10')`)
	upTo("TWSE:0056", "splits", "2021-08-02", "2022-04-01", 200, "")
	upTo("TWSE:0056", "dividends", "2021-08-02", "2022-04-01", 422, "已公告 2022-01-18 除權息")
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at) VALUES
		('TaiwanStockDividendResult','0056','2022-01-18','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":2,"before_price":100}',1,'2022-01-18')`)
	if got := upTo("TWSE:0056", "dividends", "2021-08-02", "2022-04-01", 200, ""); len(got) != 1 || got[0].(map[string]any)["price"] != .98 || got[0].(map[string]any)["date"] != "2022-01-18" {
		t.Fatal(got)
	}
	// The exchange lists every split of its own funds; TPEx has no such list.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('00720B','債券','tpex','etf');
		INSERT INTO prices(symbol,date,open,high,low,close,market,source,revision)
		SELECT '00720B',date,open,high,low,close,'tpex','test',1 FROM prices WHERE symbol='0056'`)
	upTo("TPEX:00720B", "splits", "2021-08-02", "2022-04-01", 200, "")
	f.sql(t, `UPDATE prices SET open=20,high=20,low=20,close=20 WHERE symbol='00720B' AND date>='2022-02-14'`)
	upTo("TPEX:00720B", "splits", "2021-08-02", "2022-04-01", 422, "2022-02-14")
}

// The exchange's prices of every split and change of par value through
// 2026-12-08 give the ratio of its notice.
func TestPineSplitRatiosAgreeWithNotices(t *testing.T) {
	want := map[string][2]int{"6531 2021-10-18": {2, 1}, "0053 2026-12-08": {8, 1}} // the two without a notice
	for _, n := range pineSplitNotices {
		_, code, _ := strings.Cut(n.Symbol, ":")
		want[code+" "+n.Date] = [2]int{n.Numerator, n.Denominator}
	}
	for _, tc := range []struct {
		code, date    string
		before, after float64
	}{
		{"6531", "2021-10-18", 750, 375},
		{"6415", "2022-07-13", 2485, 621.25},
		{"6613", "2022-08-29", 169, 84.5},
		{"6548", "2022-09-05", 90.6, 36.24},
		{"5536", "2022-09-19", 206, 103},
		{"3093", "2022-12-12", 109.5, 27.38},
		{"6763", "2024-09-09", 491, 49.1},
		{"8932", "2024-09-09", 169.5, 84.75},
		{"8476", "2024-11-11", 58.8, 29.4},
		{"5278", "2024-12-09", 319.5, 31.95},
		{"00632R", "2024-12-11", 3.28, 22.96},
		{"00676R", "2025-02-19", 2.04, 12.23},
		{"5314", "2025-03-31", 1390, 69.5},
		{"00663L", "2025-06-11", 170.15, 24.3},
		{"0050", "2025-06-18", 188.65, 47.16},
		{"4763", "2025-06-30", 885, 88.5},
		{"6919", "2025-07-21", 1215, 121.5},
		{"2327", "2025-08-25", 546, 136.5},
		{"00673R", "2025-10-22", 7.02, 28.08},
		{"00706L", "2025-10-22", 5.54, 22.16},
		{"8422", "2025-11-17", 250, 25},
		{"0052", "2025-11-26", 245.3, 35.04},
		{"00715L", "2025-12-10", 10.43, 20.86},
		{"7780", "2026-01-19", 185, 18.5},
		{"8932", "2026-03-09", 199.5, 99.75},
		{"00631L", "2026-03-31", 443.15, 20.14},
		{"8937", "2026-04-13", 145.5, 36.38},
		{"3086", "2026-04-20", 325, 32.5},
		{"00674R", "2026-04-22", 5.18, 25.9},
		{"00685L", "2026-07-07", 306, 12.75},
		{"5904", "2026-08-10", 720, 72},
		{"4747", "2026-08-31", 56.5, 28.25},
		{"6949", "2026-09-07", 1490, 74.5},
		{"00662", "2026-11-17", 117.8, 23.56},
		{"0053", "2026-12-08", 214.75, 26.84},
	} {
		n, d := pineSplitRatio(tc.before, tc.after)
		if got := [2]int{n, d}; got != want[tc.code+" "+tc.date] {
			t.Errorf("%s on %s: %v, not %v", tc.code, tc.date, got, want[tc.code+" "+tc.date])
		}
	}
	for _, prices := range [][2]float64{{100, 100}, {100, 97.5}, {100, 30}, {100, 0}, {0, 10}, {.05, .02}} {
		if n, d := pineSplitRatio(prices[0], prices[1]); n != 0 || d != 0 {
			t.Errorf("%v is %d for %d", prices, n, d)
		}
	}
}
