package httpapi

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestPineTaiwanBalanceRatios(t *testing.T) {
	f, cutoff := pineBalanceSheetSnapshot(t)
	var queries []pineBalanceQuery
	read := func(ticker, field, period, end string) pineBalanceQuery {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
			"?function=financial&field="+field+"&period="+period+"&end="+end, nil)
		result := pineBalanceQuery{ticker, field, period, end, status, body}
		queries = append(queries, result)
		return result
	}
	metrics := []string{"CURRENT_RATIO", "QUICK_RATIO", "EQUITY_TO_ASSET"}
	components := []string{"TOTAL_CURRENT_ASSETS", "TOTAL_CURRENT_LIABILITIES", "TOTAL_INVENTORY", "TOTAL_ASSETS", "TOTAL_EQUITY", "MINORITY_INTEREST"}
	for _, ticker := range []string{"TWSE:2330", "TWSE:2317", "TPEX:6488", "TWSE:0050"} {
		for _, period := range []string{"FQ", "FH", "FY", "TTM"} {
			for _, field := range metrics {
				read(ticker, field, period, cutoff)
			}
			if period != "TTM" {
				for _, field := range components {
					read(ticker, field, period, cutoff)
				}
			}
		}
	}
	cutoffIndex := len(queries)
	for _, field := range metrics {
		for _, end := range []string{"2026-11-12", "2026-11-13"} {
			read("TWSE_DLY:2330", field, "FQ", end)
		}
	}
	if path := os.Getenv("PINE_BALANCE_RATIO_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, queries)
		return
	}
	assertBalanceQuerySnapshot(t, "pine-site-taiwan-half-year-balances-20261202-ratios.json.gz", queries, reviewedQuarterlyEquity(t))
	expected := map[string]float64{"CURRENT_RATIO": 2.58413838372454, "QUICK_RATIO": 2.36675586177553, "EQUITY_TO_ASSET": 0.6961085970826272}
	for _, response := range queries {
		if response.Period == "TTM" {
			want := "Symbol resolve error: FUND:" + strings.Replace(response.Ticker, ":", ";", 1) + ";" + response.Field + "_TTM"
			if response.Status != 404 || response.Body["error"] != want {
				t.Fatalf("%+v", response)
			}
			continue
		}
		if response.Status != 200 {
			t.Fatalf("%+v", response)
		}
	}
	for i, field := range metrics {
		before := queries[cutoffIndex+2*i].Body["items"].([]any)
		after := queries[cutoffIndex+2*i+1].Body["items"].([]any)
		if len(after) != len(before)+1 || !reflect.DeepEqual(after[:len(before)], before) || after[len(before)].(map[string]any)["value"] != expected[field] {
			t.Fatalf("%s prior=%v, published=%v", field, before, after)
		}
	}
	// The annual filing reconciles the inventory and its purchase prepayment.
	// Its publication makes the same year-end balance available to FQ and FY.
	for _, period := range []string{"FQ", "FY"} {
		for field, want := range map[string]float64{"TOTAL_INVENTORY": 11249686000, "QUICK_RATIO": 1.06420499292964} {
			prior := read("TPEX:6488", field, period, "2025-02-25").Body["items"].([]any)
			released := read("TPEX:6488", field, period, "2025-02-26").Body["items"].([]any)
			if len(released) != len(prior)+1 || !reflect.DeepEqual(prior, released[:len(prior)]) ||
				released[len(prior)].(map[string]any)["value"] != want {
				t.Fatalf("6488 %s %s release: prior=%v, released=%v", field, period, prior, released)
			}
		}
	}
	// A changed FinMind revision does not inherit the publication evidence
	// attached to the superseded balance. Other ratios remain independent.
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}',to_jsonb((payload->>'value')::numeric+1)),revision=revision+1
		WHERE symbol='2330' AND date='2026-09-30' AND payload->>'type'='CurrentLiabilities'`)
	for i, field := range metrics {
		response := read("TWSE:2330", field, "FQ", cutoff)
		index := cutoffIndex + 2*i
		if field == "EQUITY_TO_ASSET" {
			index++
		}
		if !reflect.DeepEqual(response.Body["items"], queries[index].Body["items"]) {
			t.Fatalf("%s used inconsistent publication evidence", field)
		}
	}

	// A separately released half-year is valid. Each required component
	// must come from that same half-year even when quarterly figures exist.
	publish := func(id, line, period string, amount int) {
		t.Helper()
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			VALUES ('TaiwanStockBalanceSheet','2330',$1::date,$2,jsonb_build_object('type',$3::text,'value',$4::int),1)`, period, id, line, amount)
		f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
			VALUES ('TaiwanStockBalanceSheet','2330',$1::date,$2,'2026-10-20T09:00:00+08','2026-10-20T09:00:00+08',
				'https://example.com/half-year','{"period_months":6,"fiscal_year_end_month":12}',1)`, period, id)
	}
	values := func(field, end string) []any {
		t.Helper()
		result := read("TWSE:2330", field, "FH", end)
		if result.Status != 200 {
			t.Fatalf("%+v", result)
		}
		var amounts []any
		for _, p := range result.Body["items"].([]any) {
			amounts = append(amounts, p.(map[string]any)["value"])
		}
		return amounts
	}
	publish("half-assets", "CurrentAssets", "2025-12-31", 120)
	publish("half-debts", "CurrentLiabilities", "2025-12-31", 60)
	if len(values("QUICK_RATIO", cutoff)) != 0 || len(values("CURRENT_RATIO", "2026-10-19")) != 0 {
		t.Fatal("missing inventory or unreleased statements leaked into FH")
	}
	publish("half-inventory", "Inventories", "2025-12-31", 30)
	for _, check := range []struct {
		field string
		value float64
	}{{"CURRENT_RATIO", 2}, {"QUICK_RATIO", 1.5}} {
		if got := values(check.field, "2026-10-20"); !reflect.DeepEqual(got, []any{check.value}) {
			t.Fatalf("%s = %v", check.field, got)
		}
	}
	publish("zero-assets", "CurrentAssets", "2026-06-30", 50)
	publish("zero-debts", "CurrentLiabilities", "2026-06-30", 0)
	if got := values("CURRENT_RATIO", cutoff); !reflect.DeepEqual(got, []any{float64(2), nil}) {
		t.Fatalf("undefined denominator did not clear the previous ratio: %v", got)
	}
	publish("different-assets", "CurrentAssets", "2025-12-31", 125)
	if got := read("TWSE:2330", "CURRENT_RATIO", "FH", cutoff); got.Status != 422 {
		t.Fatalf("conflicting balances returned %+v", got)
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('QA0K','ETF fixture','twse','etf')`)
	if got := read("TWSE:QA0K", "CURRENT_RATIO", "FQ", cutoff); got.Status != 200 || got.Body["unit"] != "ratio" {
		t.Fatal("ETF distribution currency affected a dimensionless ratio", got)
	}
}
