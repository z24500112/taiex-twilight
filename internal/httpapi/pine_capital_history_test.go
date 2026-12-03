package httpapi

import (
	"crypto/sha256"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestPine3321CapitalActionHistory(t *testing.T) {
	const symbol = "TWSE:3321"
	file, err := os.ReadFile("../../testdata/pine-site-taiwan-3321-capital-20261124.json")
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct {
		Symbol, First, Cutoff string
		Records               json.RawMessage
	}
	if err = json.Unmarshal(file, &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Symbol != "3321" || snapshot.First != "2021-08-02" || snapshot.Cutoff != "2026-11-24" {
		t.Fatal("unexpected site snapshot")
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3321','同泰','twse','stock')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at)
		SELECT dataset,symbol,date,record_key,payload,revision,fetched_at FROM jsonb_to_recordset($1)
		AS r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint,fetched_at timestamptz)`, snapshot.Records)
	call := func(path string, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != want {
			t.Fatalf("%s: status %d, expected %d: %v", path, status, want, out)
		}
		return out
	}
	priceURL := func(mode, from, end string) string {
		return "/pine-adjustments/" + symbol + "?mode=" + mode + "&from=" + from + "&end=" + end
	}
	base := "/pine-data/" + symbol
	replay := make(map[string]any)
	for key, mode := range map[string]string{"Defaults": "default", "Splits": "splits", "Dividends": "dividends"} {
		items := call(priceURL(mode, snapshot.First, snapshot.Cutoff), 200)["items"].([]any)
		if len(items) != 4 {
			t.Fatalf("%s: unexpected price actions %v", mode, items)
		}
		expected := []struct {
			date  string
			price float64
		}{
			{"2023-08-31", 1000 / 430.11219230}, {"2023-11-28", 0.917727},
			{"2025-09-15", 1000 / 546.66408150}, {"2025-12-05", 0.848427},
		}
		for i, item := range items {
			row, want := item.(map[string]any), expected[i]
			if row["date"] != want.date || math.Abs(row["price"].(float64)-want.price) > 1e-12 ||
				math.Abs(row["volume"].(float64)-1/want.price) > 1e-12 || row["cash_price"] != nil {
				t.Fatalf("%s: incorrect ratio for %s: %v", mode, want.date, row)
			}
		}
		replay[key] = items
	}
	call(priceURL("splits", "2021-08-01", snapshot.Cutoff), 422)
	for end, count := range map[string]int{"2023-08-24": 0, "2023-08-31": 1, "2023-11-27": 1, "2023-11-28": 2} {
		if items := call(priceURL("splits", snapshot.First, end), 200)["items"].([]any); len(items) != count {
			t.Fatalf("adjustment before or after %s: %v", end, items)
		}
	}
	split := func(field, end string) []any {
		return call(base+"?function=splits&field="+field+"&end="+end, 200)["items"].([]any)
	}
	dates := []string{"2020-11-24", "2023-08-24", "2023-11-28", "2025-09-08", "2025-12-05"}
	for _, row := range []struct {
		key, field string
		values     []float64
	}{
		{"Numerator", "numerator", []float64{1043, 43, 1089, 273, 589}},
		{"Denominator", "denominator", []float64{1000, 100, 1000, 500, 500}},
	} {
		items := split(row.field, snapshot.Cutoff)
		if len(items) != len(dates) {
			t.Fatalf("unexpected split history %v", items)
		}
		for i, item := range items {
			point := item.(map[string]any)
			opened, err := time.Parse(time.RFC3339, dates[i]+"T09:00:00+08:00")
			if err != nil {
				t.Fatal(err)
			}
			expected := map[string]any{"time": float64(opened.UnixMilli()), "openTime": float64(opened.UnixMilli()),
				"availableAt": float64(opened.UnixMilli()), "closeTime": float64(opened.Add(270 * time.Minute).UnixMilli()), "value": row.values[i]}
			if !reflect.DeepEqual(point, expected) {
				t.Fatalf("%s %s: %v, expected %v", row.field, dates[i], point, expected)
			}
		}
		replay[row.key] = items
		for last, count := range map[string]int{"2020-11-23": 0, "2020-11-24": 1, "2023-08-23": 1, "2023-08-24": 2} {
			if got := split(row.field, last); len(got) != count {
				t.Fatalf("event boundary %s/%s: %v", row.field, last, got)
			}
		}
	}
	gross := call(base+"?function=dividends&field=gross&end="+snapshot.Cutoff, 200)["items"].([]any)
	if len(gross) != 0 {
		t.Fatalf("cash subscriptions became dividends: %v", gross)
	}
	replay["Gross"] = gross
	archive, err := json.Marshal(replay)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PINE_3321_CAPITAL_INPUT %x", sha256.Sum256(file))
	t.Logf("PINE_3321_CAPITAL_API %s", archive)
}
