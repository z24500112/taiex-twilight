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
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockSplitPrice','0050','2025-07-25','','{"before_price":100,"after_price":25}',3)`)
	get(url+"splits&end=2025-07-25", 422)
	get(url+"default&end=2025-07-25", 422)
	get("/pine-data/TWSE:0050?function=splits&field=denominator&end=2025-07-25", 422)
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
}
