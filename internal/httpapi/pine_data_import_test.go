package httpapi

import (
	"fmt"
	"net/url"
	"testing"
	"time"
)

func TestPineTSMCActualEarningsUseAcceptedSourceAndCutoff(t *testing.T) {
	f := recoverySetup(t)
	get := func(symbol, field, end string, status int) map[string]any {
		t.Helper()
		path := "/pine-data/" + symbol + "?function=earnings&field=" + field + "&end=" + end
		got, result := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if got != status {
			t.Fatalf("%s: %d want %d: %v", path, got, status, result)
		}
		return result
	}
	millis := func(stamp string) float64 {
		t.Helper()
		value, err := time.Parse(time.RFC3339, stamp)
		if err != nil {
			t.Fatal(err)
		}
		return float64(value.UnixMilli())
	}
	const symbol = "TWSE:2330"
	if items := get(symbol, "actual", "2024-04-17", 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	if items := get(symbol, "actual", "2026-04-15", 200)["items"].([]any); len(items) != 8 {
		t.Fatal(items)
	}
	for _, ticker := range []string{symbol, "TWSE_DLY:2330"} {
		response := get(ticker, "actual", "2026-04-16", 200)
		items := response["items"].([]any)
		if response["unit"] != "TWD/share" || len(items) != 9 {
			t.Fatal(response)
		}
		last := items[len(items)-1].(map[string]any)
		available := millis("2026-04-16T12:00:18Z")
		if last["time"] != available || last["availableAt"] != available || last["value"] != 22.08 ||
			last["historicalOpenTime"] != millis("2026-04-16T09:00:00+08:00") ||
			last["historicalIntradayTime"] != millis("2026-04-16T09:00:00+08:00") {
			t.Fatal(last)
		}
	}
	// No analyst estimates are recorded, and the fixture holds no 2317 statements.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock'),('2317','鴻海','twse','stock')`)
	if items := get(symbol, "estimate", "2026-04-16", 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	if items := get("TWSE:2317", "actual", "2026-04-16", 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
}

func TestPineTSMCStandardizedEarningsUseDilutedSharesAndFilingCutoff(t *testing.T) {
	f := recoverySetup(t)
	for _, tc := range []struct {
		symbol, day, available, historical string
		count                              int
		value                              float64
	}{
		{"TWSE:2330", "2026-05-14", "", "", 0, 0},
		{"TWSE:2330", "2026-05-15", "2026-05-15T07:54:38-04:00", "2026-04-16T09:00:00+08:00", 1, 22.0768},
		{"TWSE_DLY:2330", "2026-08-14", "2026-08-14T06:02:33-04:00", "2026-07-16T13:30:00+08:00", 2, 27.247},
		{"TWSE_DLY:2330", "2026-11-12", "2026-08-14T06:02:33-04:00", "2026-07-16T13:30:00+08:00", 2, 27.247},
		{"TWSE:2330", "2026-11-13", "2026-11-13T06:02:30-05:00", "2026-10-15T13:35:00+08:00", 3, 29.4256},
	} {
		t.Run(tc.symbol+"/"+tc.day, func(t *testing.T) {
			path := "/pine-data/" + tc.symbol + "?function=earnings&field=standardized&end=" + tc.day
			status, result := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
			items, ok := result["items"].([]any)
			if status != 200 || !ok || len(items) != tc.count || result["unit"] != "TWD/share" {
				t.Fatalf("%s: %d %v", path, status, result)
			}
			if tc.count == 0 {
				return
			}
			millis := func(value string) float64 {
				stamp, err := time.Parse(time.RFC3339, value)
				if err != nil {
					t.Fatal(err)
				}
				return float64(stamp.UnixMilli())
			}
			last := items[len(items)-1].(map[string]any)
			if last["value"] != tc.value || last["time"] != millis(tc.available) ||
				last["availableAt"] != millis(tc.available) || last["historicalIntradayTime"] != millis(tc.historical) ||
				last["historicalOpenTime"] != millis(tc.historical[:10]+"T09:00:00+08:00") {
				t.Fatal(last)
			}
		})
	}
}

func TestPineImportedSeriesCutoffRevisionAndPrivileges(t *testing.T) {
	f := recoverySetup(t)
	request := func(method, path string, body any, status int) map[string]any {
		t.Helper()
		code, result := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if code != status {
			t.Fatalf("%s %s: %d want %d: %v", method, path, code, status, result)
		}
		return result
	}
	millis := func(day int) int64 {
		return time.Date(2020, 2, day, 9, 0, 0, 0, time.FixedZone("Taipei", 8*3600)).UnixMilli()
	}
	point := func(day, released int, v float64) map[string]any {
		return map[string]any{"time": millis(day), "available_at": millis(released), "value": v}
	}
	batch := map[string]any{"function": "currency_rate", "symbol": "USD", "field": "TWD", "unit": "TWD/USD", "source": "測試用來源", "revision": 1, "items": []any{}}
	route := "/admin/pine-data"
	rate := "/pine-data/USD?function=currency_rate&field=TWD&end="
	request("GET", rate+"2020-02-20", nil, 422)
	request("POST", route, batch, 200)
	if got := request("GET", rate+"2020-02-20", nil, 200)["items"].([]any); len(got) != 0 {
		t.Fatal("registered empty", got)
	}
	batch["revision"] = 2
	batch["items"] = []any{point(1, 1, 30), point(10, 10, 32)}
	request("POST", route, batch, 200)
	request("POST", route, batch, 200)
	batch["items"] = []any{point(1, 3, 31)}
	request("POST", route, batch, 409)
	batch["revision"] = 3
	request("POST", route, batch, 200)
	expect := func(date string, values ...float64) {
		t.Helper()
		got := request("GET", rate+date, nil, 200)["items"].([]any)
		if len(got) != len(values) {
			t.Fatal(date, got)
		}
		for i, val := range values {
			if got[i].(map[string]any)["value"] != val {
				t.Fatal(date, got)
			}
		}
	}
	expect("2020-01-31")
	expect("2020-02-01", 30)
	expect("2020-02-03", 30, 31)
	expect("2020-02-10", 30, 31, 32)
	batch["revision"] = 4
	batch["items"] = []any{point(1, 15, 29)}
	request("POST", route, batch, 200)
	expect("2020-02-20", 30, 31, 32)
	batch["revision"] = 5
	batch["items"] = []any{point(16, 17, 0)}
	request("POST", route, batch, 400)
	request("GET", "/pine-data/XX?function=currency_rate&field=TWD&end=2020-02-20", nil, 404)
	request("GET", "/pine-data/NONE?function=currency_rate&field=USD&end=2020-02-20", nil, 404)
	request("GET", "/pine-data/USDT?function=currency_rate&field=USD&end=2020-02-20", nil, 422)
	batch["symbol"], batch["field"], batch["unit"], batch["revision"] = "USDT", "USD", "USD/USDT", 1
	batch["items"] = []any{point(1, 1, 0.999)}
	request("POST", route, batch, 200)
	stablecoin := request("GET", "/pine-data/USDT?function=currency_rate&field=USD&end=2020-02-20", nil, 200)
	if items := stablecoin["items"].([]any); stablecoin["unit"] != "USD/USDT" || len(items) != 1 || items[0].(map[string]any)["value"] != 0.999 {
		t.Fatal("USDT series", stablecoin)
	}
	for _, tc := range []struct {
		fn, symbol, field, period, unit string
		value                           float64
	}{
		{"splits", "TWSE:2330", "numerator", "", "ratio", 5},
		{"splits", "TWSE:2330", "denominator", "", "ratio", 1},
		{"earnings", "TWSE:2330", "estimate", "", "TWD/share", -0.3},
		{"earnings", "NYSE:BRK.B", "actual", "", "USD/share", 28.3},
		{"economic", "TW", "GDP", "", "TWD", 0},
		{"financial", "TWSE:2330", "TOTAL_REVENUE", "TTM", "TWD", 10},
		{"financial", "TWSE:0050", "AUM", "D", "TWD", 1200000},
		{"financial", "TWSE:0050", "FUND_FLOWS", "D", "TWD", -150},
		{"financial", "TWSE:0050", "NAV", "D", "TWD/share", 55.8},
		{"financial", "TWSE:0050", "NAV_ALL", "D", "TWD", 2234},
		{"quandl", "BCHAIN/HRATE", "0", "", "TH/s", 34.5},
	} {
		input := map[string]any{"function": tc.fn, "symbol": tc.symbol, "field": tc.field, "period": tc.period, "unit": tc.unit, "source": "財報驗收", "revision": 1, "items": []any{point(1, 5, tc.value)}}
		request("POST", route, input, 200)
		path := fmt.Sprintf("/pine-data/%s?function=%s&field=%s&period=%s&end=", url.PathEscape(tc.symbol), tc.fn, tc.field, tc.period)
		if got := request("GET", path+"2020-02-04", nil, 200)["items"].([]any); len(got) != 0 {
			t.Fatal("unpublished", got)
		}
		got := request("GET", path+"2020-02-05", nil, 200)["items"].([]any)
		anchor := millis(5)
		if tc.fn == "economic" || (tc.fn == "financial" && tc.period != "D") {
			anchor = millis(1)
		}
		if len(got) != 1 || got[0].(map[string]any)["value"] != tc.value || got[0].(map[string]any)["time"] != float64(anchor) {
			t.Fatal(tc, got)
		}
		if tc.fn == "economic" && got[0].(map[string]any)["availableAt"] != float64(millis(5)) {
			t.Fatal("economic availability separate from the history anchor", got)
		}
	}
	delayedRevenue := "/pine-data/TWSE_DLY:2330?function=financial&field=TOTAL_REVENUE&period=TTM&end=2020-02-05"
	if points := request("GET", delayedRevenue, nil, 200)["items"].([]any); len(points) != 1 || points[0].(map[string]any)["value"] != 10.0 {
		t.Fatal("delayed ticker must find the imported TWSE series", points)
	}
	request("POST", route, map[string]any{
		"function": "financial", "symbol": "TWSE_DLY:2330", "field": "TOTAL_REVENUE", "period": "TTM",
		"unit": "TWD", "source": "延遲行情資料測試", "revision": 1, "items": []any{point(1, 5, 11)},
	}, 200)
	if points := request("GET", delayedRevenue, nil, 200)["items"].([]any); len(points) != 1 || points[0].(map[string]any)["value"] != 11.0 {
		t.Fatal("an exact imported series must take precedence", points)
	}
	for _, invalid := range []string{
		"/pine-data/TWSE:0050?function=financial&field=NAV&period=FQ",
		"/pine-data/TWSE:0050?function=financial&field=TOTAL_REVENUE&period=D",
		"/pine-data/TWSE:0050?function=financial&field=UNRECOGNIZED&period=FQ",
	} {
		request("GET", invalid+"&end=2020-02-20", nil, 422)
	}
	request("GET", "/pine-data/TW?function=economic&field=UNRECOGNIZED&end=2020-02-20", nil, 404)
	request("GET", "/pine-data/XX?function=economic&field=GDP&end=2020-02-20", nil, 404)
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	request("POST", route, batch, 403)
	expect("2020-02-20", 30, 31, 32)
}

func TestPineEconomicIdentifiersAndPolicyRateCutoffs(t *testing.T) {
	f := recoverySetup(t)
	call := func(method, route string, body any, status int) map[string]any {
		t.Helper()
		got, response := otpHTTP(t, f.client, f.srv.URL, method, route, body)
		if got != status {
			t.Fatalf("%s %s: %d want %d: %v", method, route, got, status, response)
		}
		return response
	}
	route := func(region, field, end string) string {
		return "/pine-data/" + url.PathEscape(region) + "?function=economic&field=" + url.QueryEscape(field) + "&end=" + end
	}
	for _, test := range []struct {
		region, field, message string
	}{
		{"ZZ", "GDP", "Invalid symbol: ECONOMICS:ZZGDP"},
		{"TW", "PINEECONOMYINVALID", "Invalid symbol: ECONOMICS:TWPINEECONOMYINVALID"},
		{"TW", "NFP", "Invalid symbol: ECONOMICS:TWNFP"},
		{" TW ", "INTR", "Symbol resolve error: ECONOMICS: TW INTR"},
		{"TW", " INTR ", "Symbol resolve error: ECONOMICS:TW INTR"},
	} {
		got := call("GET", route(test.region, test.field, "2026-09-17"), nil, 404)
		if got["error"] != test.message {
			t.Fatalf("%s/%s: %v", test.region, test.field, got)
		}
	}
	call("GET", route("US", "UR", "2026-09-17"), nil, 422)
	for _, test := range []struct {
		end, last string
		count     int
		rate      float64
	}{
		{"2017-06-21", "", 0, 0},
		{"2017-06-22", "2017-06-22", 1, 1.375},
		{"2024-03-20", "2023-12-14", 27, 1.875},
		{"2024-03-21", "2024-03-21", 28, 2},
		{"2026-09-17", "2026-09-17", 38, 2},
	} {
		result := call("GET", route("tw", "intr", test.end), nil, 200)
		points := result["items"].([]any)
		if result["unit"] != "percent" || len(points) != test.count {
			t.Fatal(test, result)
		}
		if test.count == 0 {
			continue
		}
		stamp, err := time.Parse(time.DateOnly, test.last)
		if err != nil {
			t.Fatal(err)
		}
		last := points[len(points)-1].(map[string]any)
		publicationBound := stamp.Add(16*time.Hour).UnixMilli() - 1 // End of the Taipei day.
		if last["value"] != test.rate || last["time"] != float64(stamp.UnixMilli()) || last["availableAt"] != float64(publicationBound) {
			t.Fatal(test, last)
		}
	}
	for _, test := range []struct {
		end, last, releasedAt string
		rate                  float64
	}{
		{"2020-03-03", "2020-03-03", "2020-03-03T10:00:00-05:00", 1.25},
		{"2020-03-15", "2020-03-03", "2020-03-03T10:00:00-05:00", 1.25},
		{"2020-03-16", "2020-03-15", "2020-03-15T17:00:00-04:00", 0.25},
		{"2026-09-16", "2026-07-29", "2026-07-29T14:00:00-04:00", 3.75},
		{"2026-09-17", "2026-09-16", "2026-09-16T14:00:00-04:00", 4},
		{"2026-10-29", "2026-10-28", "2026-10-28T14:00:00-04:00", 4},
	} {
		result := call("GET", route("us", "intr", test.end), nil, 200)
		points := result["items"].([]any)
		date, dateErr := time.Parse(time.DateOnly, test.last)
		release, releaseErr := time.Parse(time.RFC3339, test.releasedAt)
		if dateErr != nil || releaseErr != nil || result["unit"] != "percent" || len(points) == 0 {
			t.Fatal(test, result)
		}
		last := points[len(points)-1].(map[string]any)
		if last["value"] != test.rate || last["time"] != float64(date.UnixMilli()) ||
			last["availableAt"] != float64(release.UnixMilli()) {
			t.Fatal(test, last)
		}
		if test.end == "2026-10-29" && len(points) != 76 {
			t.Fatal("missing FOMC releases", len(points))
		}
	}
	imported := map[string]any{
		"function": "economic", "symbol": "TW", "field": "INTR",
		"unit": "percent", "source": "測試來源", "revision": 1, "items": []any{},
	}
	call("POST", "/admin/pine-data", imported, 200)
	result := call("GET", route("TW", "intr", "2026-09-17"), nil, 200)
	if result["dataset"] != imported["source"] || len(result["items"].([]any)) != 0 {
		t.Fatal("registered economic feed takes precedence", result)
	}
}

func TestPineUSMonthlyEconomicRevisionsAtAnalysisCutoff(t *testing.T) {
	f := recoverySetup(t)
	read := func(field, end string) []any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/US?function=economic&field="+field+"&end="+end, nil)
		unit := map[string]string{"CPI": "index", "NFP": "count"}
		if code != 200 || data["unit"] != unit[field] {
			t.Fatalf("%s %s: %d %v", field, end, code, data)
		}
		items := data["items"].([]any)
		var prior float64
		cutoff, err := time.Parse(time.RFC3339Nano, end+"T23:59:59.999+08:00")
		if err != nil {
			t.Fatal(err)
		}
		for _, raw := range items {
			point := raw.(map[string]any)
			stamp := point["time"].(float64)
			if stamp <= prior || point["availableAt"].(float64) > float64(cutoff.UnixMilli()) {
				t.Fatal("unexpected observation order or release date", point)
			}
			prior = stamp
		}
		return items
	}
	for _, test := range []struct {
		field, end, period, release string
		value                       float64
	}{
		{"CPI", "2025-12-17", "2025-11-30", "", 0},
		{"CPI", "2025-12-18", "2025-10-31", "", 0},
		{"CPI", "2025-12-18", "2025-11-30", "2025-12-18T13:30:00Z", 324.122},
		{"CPI", "2026-11-10", "2026-10-31", "2026-11-10T13:30:00Z", 337.511},
		{"NFP", "2025-12-15", "2025-10-31", "", 0},
		{"NFP", "2025-12-16", "2025-10-31", "2025-12-16T13:30:00Z", -105000},
		{"NFP", "2025-12-16", "2025-11-30", "2025-12-16T13:30:00Z", 64000},
		{"NFP", "2026-01-09", "2025-10-31", "2026-01-09T13:30:00Z", -173000},
		{"NFP", "2026-02-10", "2025-10-31", "2026-01-09T13:30:00Z", -173000},
		{"NFP", "2026-02-11", "2025-10-31", "2026-02-11T13:30:00Z", -140000},
		{"NFP", "2020-05-08", "2020-04-30", "2020-05-08T12:30:00Z", -20500000},
		{"NFP", "2020-05-12", "2020-04-30", "2020-05-12T03:59:59.999Z", -20537000},
	} {
		period, err := time.Parse(time.DateOnly, test.period)
		if err != nil {
			t.Fatal(err)
		}
		var found map[string]any
		for _, raw := range read(test.field, test.end) {
			point := raw.(map[string]any)
			if point["time"] == float64(period.UnixMilli()) {
				found = point
				break
			}
		}
		if test.release == "" {
			if found != nil {
				t.Fatal(test, found)
			}
			continue
		}
		release, err := time.Parse(time.RFC3339Nano, test.release)
		if err != nil || found["value"] != test.value || found["availableAt"] != float64(release.UnixMilli()) {
			t.Fatal(test, found)
		}
	}
	if cpi, payroll := read("CPI", "2026-11-24"), read("NFP", "2026-11-24"); len(cpi) != 111 || len(payroll) != 112 {
		t.Fatalf("CPI months %d, payroll months %d", len(cpi), len(payroll))
	}
}

func TestPineTaiwanMonthlyEconomicRevisionsAtAnalysisCutoff(t *testing.T) {
	f := recoverySetup(t)
	for _, test := range []struct {
		field, end, period, available string
		value                         float64
	}{
		{"CPI", "2017-08-07", "2017-07-31", "", 0},
		{"CPI", "2017-08-08", "2017-07-31", "2017-08-08T08:00:00Z", 105.83},
		{"CPI", "2018-02-05", "2017-07-31", "2017-08-08T08:00:00Z", 105.83},
		{"CPI", "2018-02-06", "2017-07-31", "2018-02-06T08:00:00Z", 100.7},
		{"CPI", "2023-02-08", "2022-12-31", "2023-01-06T08:00:00Z", 108.27},
		{"CPI", "2023-02-09", "2022-12-31", "2023-02-09T08:00:00Z", 103.78},
		{"CPI", "2023-02-09", "2023-01-31", "2023-02-09T08:00:00Z", 104.7},
		{"CPI", "2023-03-07", "2023-01-31", "2023-03-07T08:00:00Z", 104.71},
		{"CPI", "2026-08-06", "2026-06-30", "2026-08-06T08:00:00Z", 112},
		{"CPI", "2026-09-08", "2026-06-30", "2026-09-08T08:00:00Z", 111.96},
		{"IRYY", "2026-11-04", "2026-09-30", "2026-10-07T08:00:00Z", 2.73},
		{"IRYY", "2026-11-05", "2026-09-30", "2026-11-05T08:00:00Z", 2.74},
		{"UR", "2017-11-22", "2017-10-31", "2017-11-22T08:00:00Z", 3.69},
		{"UR", "2018-12-21", "2018-11-30", "", 0},
		{"UR", "2018-12-22", "2018-11-30", "2018-12-22T15:59:59.999Z", 3.69},
		{"UR", "2023-02-22", "2023-01-31", "2023-02-22T08:00:00Z", 3.60},
		{"UR", "2024-02-29", "2023-01-31", "2024-02-29T08:00:00Z", 3.57},
		{"UR", "2026-11-22", "2026-10-31", "", 0},
		{"UR", "2026-11-23", "2026-10-31", "2026-11-23T08:00:00Z", 3.33},
	} {
		t.Run(test.field+"/"+test.end+"/"+test.period, func(t *testing.T) {
			code, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TW?function=economic&field="+test.field+"&end="+test.end, nil)
			units := map[string]string{"CPI": "index", "IRYY": "percent", "UR": "percent"}
			if code != 200 || body["unit"] != units[test.field] {
				t.Fatalf("http %d: %v", code, body)
			}
			period, err := time.Parse(time.DateOnly, test.period)
			if err != nil {
				t.Fatal(err)
			}
			cutoff, err := time.Parse(time.RFC3339Nano, test.end+"T23:59:59.999+08:00")
			if err != nil {
				t.Fatal(err)
			}
			var prior float64
			var found map[string]any
			for _, item := range body["items"].([]any) {
				point := item.(map[string]any)
				stamp := point["time"].(float64)
				if stamp <= prior || point["availableAt"].(float64) > float64(cutoff.UnixMilli()) {
					t.Fatalf("unexpected order or future observation: %v", point)
				}
				prior = stamp
				if stamp == float64(period.UnixMilli()) {
					found = point
				}
			}
			if test.available == "" {
				if found != nil {
					t.Fatalf("unpublished observation returned: %v", found)
				}
				return
			}
			available, err := time.Parse(time.RFC3339Nano, test.available)
			if err != nil {
				t.Fatal(err)
			}
			if found == nil || found["value"] != test.value || found["availableAt"] != float64(available.UnixMilli()) {
				t.Fatalf("want %v at %s, got %v", test.value, test.available, found)
			}
		})
	}
}

func TestPineSeedFeedPreservesOHLCVAndPublicationCutoff(t *testing.T) {
	f := recoverySetup(t)
	call := func(method, path string, body any, status int) map[string]any {
		t.Helper()
		got, response := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if got != status {
			t.Fatal(path, got, response)
		}
		return response
	}
	base := "/pine-data/seed_my_repo?function=seed&field=TEST_FEED&end="
	utc := func(day int) int64 { return time.Date(2020, 2, day, 0, 0, 0, 0, time.UTC).UnixMilli() }
	batch := map[string]any{"function": "seed", "symbol": "seed_my_repo", "field": "TEST_FEED", "unit": "OHLCV", "source": "測試 OHLCV", "revision": 1, "items": []any{}}
	call("GET", base+"2020-02-01", nil, 404)
	call("POST", "/admin/pine-data", batch, 200)
	if got := call("GET", base+"2020-02-01", nil, 200)["items"].([]any); len(got) != 0 {
		t.Fatal(got)
	}
	p := map[string]any{"time": utc(1), "available_at": utc(2), "open": 2, "high": 4, "low": 1, "close": 3, "volume": 0}
	batch["revision"] = 2
	batch["items"] = []any{p}
	call("POST", "/admin/pine-data", batch, 200)
	if got := call("GET", base+"2020-02-01", nil, 200)["items"].([]any); len(got) != 0 {
		t.Fatal("unreleased seed data", got)
	}
	p["available_at"] = utc(4)
	p["close"] = 2
	batch["revision"] = 3
	call("POST", "/admin/pine-data", batch, 200)
	for day, wantClose := range map[int]float64{3: 3, 4: 2} {
		got := call("GET", base+fmt.Sprintf("2020-02-%02d", day), nil, 200)["items"].([]any)
		if len(got) != 1 {
			t.Fatal(got)
		}
		bar := got[0].(map[string]any)
		if bar["openTime"] != float64(utc(1)) || bar["closeTime"] != float64(utc(2)) || bar["volume"] != 0.0 || bar["open"] != 2.0 || bar["high"] != 4.0 || bar["low"] != 1.0 || bar["close"] != wantClose {
			t.Fatal(bar)
		}
	}
	batch["revision"] = 4
	p["low"] = 5
	call("POST", "/admin/pine-data", batch, 400)
	call("GET", "/pine-data/BCHAIN%2FHRATE?function=quandl&field=4&end=2020-02-01", nil, 404)
}

func TestPineImportedEventWindowsAndRevisions(t *testing.T) {
	f := recoverySetup(t)
	request := func(method, path string, body any, status int) map[string]any {
		t.Helper()
		got, result := otpHTTP(t, f.client, f.srv.URL, method, path, body)
		if got != status {
			t.Fatalf("%s %s: %d want %d: %v", method, path, got, status, result)
		}
		return result
	}
	millis := func(value string) int64 {
		t.Helper()
		v, err := time.Parse(time.RFC3339, value)
		if err != nil {
			t.Fatal(err)
		}
		return v.UnixMilli()
	}
	start := millis("2020-02-03T09:00:00+08:00")
	end := millis("2020-02-03T13:30:00+08:00")
	firstRelease := millis("2020-02-03T11:45:00+08:00")
	revision := millis("2020-02-05T11:15:00+08:00")
	event := map[string]any{"time": start, "close_time": end, "available_at": firstRelease, "value": 3}
	batch := map[string]any{"function": "earnings", "symbol": "TWSE:2330", "field": "actual", "source": "local fixture", "unit": "TWD/share", "revision": 1, "items": []any{event}}
	api := "/admin/pine-data"
	path := "/pine-data/TWSE:2330?function=earnings&field=actual&end="
	request("POST", api, batch, 200)
	request("POST", api, batch, 200)
	if rows := request("GET", path+"2020-02-02", nil, 200)["items"].([]any); len(rows) != 0 {
		t.Fatal(rows)
	}
	seen := request("GET", path+"2020-02-03", nil, 200)["items"].([]any)[0].(map[string]any)
	if seen["time"] != float64(firstRelease) || seen["openTime"] != float64(start) || seen["closeTime"] != float64(end) || seen["availableAt"] != float64(firstRelease) {
		t.Fatal(seen)
	}
	batch["revision"] = 2
	event["value"], event["available_at"], event["close_time"] = 4, revision, start
	request("POST", api, batch, 400)
	event["close_time"] = end
	request("POST", api, batch, 200)
	if rows := request("GET", path+"2020-02-04", nil, 200)["items"].([]any); len(rows) != 1 {
		t.Fatal(rows)
	}
	rows := request("GET", path+"2020-02-05", nil, 200)["items"].([]any)
	if len(rows) != 2 {
		t.Fatal(rows)
	}
	last := rows[1].(map[string]any)
	if last["time"] != float64(revision) || last["availableAt"] != float64(revision) || last["openTime"] != float64(start) || last["value"] != 4.0 {
		t.Fatal(last)
	}
	batch["function"], batch["symbol"], batch["field"], batch["unit"], batch["revision"] = "currency_rate", "USD", "TWD", "TWD/USD", 1
	request("POST", api, batch, 400)

	paidAt := millis("2025-01-17T09:00:00+08:00")
	missingAt := millis("2025-07-21T09:00:00+08:00")
	missing := map[string]any{"time": missingAt, "available_at": missingAt, "close_time": missingAt + (4*time.Hour + 30*time.Minute).Milliseconds(), "value": nil}
	net := map[string]any{"function": "dividends", "symbol": "TWSE:0050", "field": "net", "source": "local fixture",
		"unit": "TWD/share", "revision": 1, "items": []any{map[string]any{"time": paidAt, "available_at": paidAt, "value": 0.675}, missing}}
	netPath := "/pine-data/TWSE:0050?function=dividends&field=net&end="
	request("POST", api, net, 400)
	missing["missing"] = true
	request("POST", api, net, 200)
	request("POST", api, net, 200)
	if rows := request("GET", netPath+"2025-07-20", nil, 200)["items"].([]any); len(rows) != 1 || rows[0].(map[string]any)["value"] != 0.675 {
		t.Fatal(rows)
	}
	items := request("GET", netPath+"2025-07-21", nil, 200)["items"].([]any)
	if len(items) != 2 {
		t.Fatal(items)
	}
	pulse := items[1].(map[string]any)
	if value, present := pulse["value"]; !present || value != nil || pulse["openTime"] != float64(missingAt) ||
		pulse["closeTime"] != float64(missingAt+(4*time.Hour+30*time.Minute).Milliseconds()) {
		t.Fatal(pulse)
	}
}
