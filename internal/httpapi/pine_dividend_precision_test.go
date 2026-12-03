package httpapi

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

func TestPineDividendHistoryCutoffEvents(t *testing.T) {
	file, err := os.Open("../../testdata/pine-site-taiwan-dividend-history-events-through-20261126.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var events json.RawMessage
	if err = json.NewDecoder(reader).Decode(&events); err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock'),('0050','元大台灣50','twse','etf')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT kind,symbol,date,'source-'||ordinality,payload,revision FROM jsonb_array_elements($1) WITH ORDINALITY AS e(row,ordinality)
		CROSS JOIN LATERAL jsonb_to_record(e.row) AS r(kind text,symbol text,date date,payload jsonb,revision bigint)`, events)
	raw, err := os.ReadFile("../../testdata/pine-site-taiwan-dividend-precision-api-20261126.json")
	if err != nil {
		t.Fatal(err)
	}
	var expected map[string][]any
	if err = json.Unmarshal(raw, &expected); err != nil {
		t.Fatal(err)
	}
	for _, symbol := range []string{"0050", "2330"} {
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TWSE_DLY:"+symbol+"?function=dividends&field=gross&end=2026-11-26", nil)
		if status != 200 || body["unit"] != "TWD/share" || !reflect.DeepEqual(expected[symbol], body["items"]) {
			t.Fatalf("%s updated dividend inputs differ: %d %v", symbol, status, body)
		}
	}
}

func TestPineDividendPolicyPrecision(t *testing.T) {
	file, err := os.Open("../../testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var site struct {
		Cutoff             string
		Instrument, Events json.RawMessage
	}
	if err := json.NewDecoder(reader).Decode(&site); err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind)
		SELECT symbol,symbol,market,kind FROM jsonb_to_recordset($1) AS r(symbol text,market text,kind text)`, site.Instrument)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT kind,symbol,date,'source-'||ordinality,payload,revision FROM jsonb_array_elements($1) WITH ORDINALITY AS e(row,ordinality)
		CROSS JOIN LATERAL jsonb_to_record(e.row) AS r(kind text,symbol text,date date,payload jsonb,revision bigint)`, site.Events)
	gross := func(symbol, end string) []any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TWSE_DLY:"+symbol+"?function=dividends&field=gross&end="+end, nil)
		if status != 200 || out["unit"] != "TWD/share" {
			t.Fatalf("dividends %s %s: %d %v", symbol, end, status, out)
		}
		return out["items"].([]any)
	}
	wantEx := func(before, ex string, value float64) {
		t.Helper()
		previous, on := gross("2330", before), gross("2330", ex)
		if len(on) != len(previous)+1 || !reflect.DeepEqual(previous, on[:len(previous)]) || on[len(previous)].(map[string]any)["value"] != value {
			t.Fatalf("event boundary %s: before %v, on %v", ex, previous, on)
		}
	}
	wantEx("2023-03-15", "2023-03-16", 2.74981999)
	wantEx("2024-06-12", "2024-06-13", 3.499789)
	wantEx("2025-09-15", "2025-09-16", 5.00001812)
	wantEx("2026-03-16", "2026-03-17", 6.00003576)
	wantEx("2026-06-10", "2026-06-11", 6.00003576)
	series := map[string][]any{"2330": gross("2330", site.Cutoff), "0050": gross("0050", site.Cutoff)}
	data, err := json.Marshal(series)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PINE_DIVIDEND_PRECISION_API %s", data)
	saved, err := os.ReadFile("../../testdata/pine-site-taiwan-dividend-precision-api-20261126.json")
	if err != nil {
		t.Fatal(err)
	}
	var replay map[string][]any
	if err := json.Unmarshal(saved, &replay); err != nil || !reflect.DeepEqual(replay, series) {
		t.Fatalf("browser replay inputs differ from the stock API: %v", err)
	}

	// A different issuer amount or exchange result must retain the site's own value.
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{CashEarningsDistribution}','5.000099')
		WHERE dataset='TaiwanStockDividend' AND symbol='2330' AND payload->>'CashExDividendTradingDate'='2025-09-16'`)
	wantEx("2025-09-15", "2025-09-16", 5.00001717)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{stock_and_cache_dividend}','6.25')
		WHERE dataset='TaiwanStockDividendResult' AND symbol='2330' AND date='2026-06-11'`)
	wantEx("2026-06-10", "2026-06-11", 6.25)
}
