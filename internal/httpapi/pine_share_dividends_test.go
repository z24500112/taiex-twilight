package httpapi

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestPineShareDividendFactorsAndRequests(t *testing.T) {
	file, err := os.Open("../../testdata/pine-site-taiwan-share-actions-20261124.json.gz")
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
		Cutoff                        string
		References, Records, Coverage json.RawMessage
		MarketPeriods                 json.RawMessage `json:"market_periods"`
	}
	if err = json.NewDecoder(reader).Decode(&site); err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind)
	    SELECT symbol,name,market,kind FROM jsonb_to_recordset($1) AS r(symbol text,name text,market text,kind text)`, site.References)
	f.sql(t, `INSERT INTO market_periods(symbol,market,from_date,to_date,source)
	    SELECT symbol,market,from_date,to_date,'site-snapshot' FROM jsonb_to_recordset($1)
	    AS r(symbol text,market text,from_date date,to_date date)`, site.MarketPeriods)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at)
	    SELECT dataset,symbol,date,record_key,payload,revision,fetched_at FROM jsonb_to_recordset($1)
	    AS r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint,fetched_at timestamptz)`, site.Records)
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
	    SELECT symbol,dataset,start_date,end_date,source,status,rows FROM jsonb_to_recordset($1)
	    AS r(symbol text,dataset text,start_date date,end_date date,source text,status text,rows int)`, site.Coverage)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('3311','閎暉','twse','stock'),('5468','凱鈺','tpex','stock'),('8084','巨虹','tpex','stock')`)

	const from = "2024-06-03"
	targets := []string{"TPEX:5904", "TWSE:2881", "TWSE:2882"}
	call := func(path string, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != want {
			t.Fatalf("%s: status %d, expected %d: %v", path, status, want, out)
		}
		return out
	}
	adjustment := func(symbol, mode, end string) string {
		return "/pine-adjustments/" + symbol + "?from=" + from + "&end=" + end + "&mode=" + mode
	}
	type results struct {
		Defaults, Splits, Dividends     any
		SplitCoverage, DividendCoverage any
		Numerator, Denominator, Gross   any
	}
	audit := make(map[string]*results, len(targets))
	for _, symbol := range targets {
		outside := func(mode string) string {
			return strings.Replace(adjustment(symbol, mode, site.Cutoff), from, "2024-05-30", 1) // the answers begin on 06-01
		}
		audit[symbol] = &results{
			Defaults:         call(adjustment(symbol, "default", site.Cutoff), 200)["items"],
			SplitCoverage:    call(outside("splits"), 422)["error"],
			DividendCoverage: call(outside("dividends"), 422)["error"],
		}
	}
	for _, symbol := range targets {
		c := audit[symbol]
		c.Splits = call(adjustment(symbol, "splits", site.Cutoff), 200)["items"]
		c.Dividends = call(adjustment(symbol, "dividends", site.Cutoff), 200)["items"]
		// A day earlier the register does not reach, and the answers of all days
		// but the last tell the same.
		if symbol == "TPEX:5904" {
			for mode, want := range map[string]any{"splits": c.Splits, "dividends": c.Dividends} {
				if got := call(strings.Replace(adjustment(symbol, mode, site.Cutoff), from, "2024-05-31", 1), 200)["items"]; !reflect.DeepEqual(got, want) {
					t.Fatalf("%s from the answers: %v, from the register: %v", mode, got, want)
				}
			}
		}
		base := "/pine-data/" + symbol + "?end=" + site.Cutoff
		if symbol != "TWSE:2882" {
			c.Numerator = call(base+"&function=splits&field=numerator", 200)["items"]
			c.Denominator = call(base+"&function=splits&field=denominator", 200)["items"]
		}
		c.Gross = call(base+"&function=dividends&field=gross", 200)["items"]
	}
	poya, fubon := audit["TPEX:5904"], audit["TWSE:2881"]
	check := func(items any, i int, date string, price, volume, cash float64) {
		t.Helper()
		row := items.([]any)[i].(map[string]any)
		if row["date"] != date || math.Abs(row["price"].(float64)-price) > 1e-12 || math.Abs(row["volume"].(float64)-volume) > 1e-12 ||
			(cash == 0 && row["cash_price"] != nil) || (cash != 0 && row["cash_price"] != cash) {
			t.Fatalf("incorrect factor: %+v", row)
		}
	}
	check(poya.Defaults, 0, "2024-06-21", 0.990099, 1/0.990099, 0)
	check(poya.Defaults, 1, "2025-07-15", 0.990099, 1/0.990099, 0)
	check(poya.Defaults, 2, "2026-08-10", 0.1, 10, 0)
	check(poya.Dividends, 0, "2024-06-21", 0.990099*0.96007605, 1/0.990099, 0.96007605)
	check(poya.Dividends, 1, "2025-07-15", 0.990099*0.95481336, 1/0.990099, 0.95481336)
	check(fubon.Defaults, 0, "2024-09-09", 0.952380, 1/0.952380, 0)
	check(fubon.Defaults, 1, "2025-09-25", 0.975609, 1/0.975609, 0)
	check(fubon.Dividends, 1, "2024-09-09", 0.952380, 1/0.952380, 0)
	events := func(items any, expected ...float64) {
		t.Helper()
		rows := items.([]any)
		if len(rows) != len(expected) {
			t.Fatalf("expected %v: got %v", expected, rows)
		}
		for i, item := range rows {
			if item.(map[string]any)["value"] != expected[i] {
				t.Fatalf("values differ: %v", rows)
			}
		}
	}
	events(poya.Numerator, 101, 101, 10)
	events(poya.Denominator, 100, 100, 1)
	events(poya.Gross, 21, 23, 25.5)
	events(fubon.Numerator, 21, 128)
	events(fubon.Denominator, 20, 125)
	events(fubon.Gross, 2.5, 4.25, 4.25)
	events(call("/pine-data/TPEX:5904?end=2024-06-20&function=splits&field=numerator", 200)["items"])
	if rows := call(adjustment("TPEX:5904", "default", "2024-06-20"), 200)["items"].([]any); len(rows) != 0 {
		t.Fatalf("share dividend leaked before its ex-date: %v", rows)
	}
	if out := call("/instruments/2881?date=2024-09-09", 200); out["pine_split_history"] != true {
		t.Fatalf("chart would omit default adjustment: %v", out)
	}
	rights := make(map[string]*results)
	for _, symbol := range []string{"TWSE:2881", "TPEX:5904", "TWSE:3321", "TWSE:3311", "TPEX:5468"} {
		if existing := audit[symbol]; existing != nil {
			rights[symbol] = existing
			continue
		}
		base := "/pine-data/" + symbol + "?end=" + site.Cutoff + "&function=splits&field="
		rights[symbol] = &results{
			Defaults:    call(adjustment(symbol, "default", site.Cutoff), 200)["items"],
			Splits:      call(adjustment(symbol, "splits", site.Cutoff), 200)["items"],
			Dividends:   call(adjustment(symbol, "dividends", site.Cutoff), 200)["items"],
			Numerator:   call(base+"numerator", 200)["items"],
			Denominator: call(base+"denominator", 200)["items"],
		}
	}
	check(rights["TWSE:3321"].Splits, 0, "2025-09-15", 1000/546.6640815, 546.6640815/1000, 0)
	check(rights["TWSE:3321"].Splits, 1, "2025-12-05", 0.848427, 1/0.848427, 0)
	check(rights["TWSE:3311"].Splits, 0, "2025-06-19", 0.938821, 1/0.938821, 0)
	check(rights["TPEX:5468"].Splits, 0, "2025-08-28", 0.91412, 1/0.91412, 0)
	events(rights["TWSE:3321"].Numerator, 1043, 43, 1089, 273, 589)
	events(rights["TWSE:3321"].Denominator, 1000, 100, 1000, 500, 500)
	events(rights["TWSE:3311"].Numerator, 1081)
	events(rights["TWSE:3311"].Denominator, 1000)
	events(rights["TPEX:5468"].Numerator, 1093)
	events(rights["TPEX:5468"].Denominator, 1000)
	events(call("/pine-data/TWSE:3321?end=2025-09-07&function=splits&field=numerator", 200)["items"], 1043, 43, 1089)
	events(call("/pine-data/TWSE:3321?end=2025-09-08&function=splits&field=numerator", 200)["items"], 1043, 43, 1089, 273)
	events(call(adjustment("TWSE:3321", "splits", "2025-09-08"), 200)["items"])
	// 1529 has no registered share action: its days take the terms of the
	// dividend policy, which give the exchange's values.
	rights["TWSE:1529"] = &results{
		Splits:    call(adjustment("TWSE:1529", "splits", site.Cutoff), 200)["items"],
		Dividends: call(adjustment("TWSE:1529", "dividends", site.Cutoff), 200)["items"],
	}
	wen := rights["TWSE:1529"]
	check(wen.Splits, 0, "2024-07-25", 0.970874, 1/0.970874, 0)
	check(wen.Splits, 1, "2026-07-21", 0.952381*0.957097, 1/(0.952381*0.957097), 0)
	check(wen.Dividends, 2, "2026-07-21", 0.952381*0.957097*0.9754902, 1/(0.952381*0.957097), 0.9754902)
	record, err := json.Marshal(audit)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PINE_SHARE_ACTIONS_API %s", record)
	record, err = json.Marshal(rights)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PINE_RIGHTS_TERMS_API %s", record)

	// Earliest price in the site's read-only history and the TPEx row which
	// remains listed in the ex-date report after the issuer's cancellation.
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision)
		VALUES('8084','2021-08-02',77.5,77.5,74.9,75.1,137001,'tpex','finmind',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividendResult','8084','2026-08-26','0','{"stock_or_cache_dividend":"除權","stock_and_cache_dividend":0.782883,"before_price":46.9}',1)`)
	const iris = "/pine-adjustments/TPEX:8084?from=2021-08-02&end="
	for _, mode := range []string{"splits", "dividends"} {
		call(iris+"2026-09-23&mode="+mode, 422)
		events(call(iris+site.Cutoff+"&mode="+mode, 200)["items"])
	}
	ctx := context.Background()
	tx, err := f.app.S.DB.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	stamp, _ := time.Parse(time.RFC3339, "2026-09-24T20:53:23+08:00")
	for _, cutoff := range []int64{stamp.UnixMilli() - 1, stamp.UnixMilli()} {
		factors, err := loadPineFactors(ctx, tx, "TPEX:8084", "8084", "TPEX", "stock", "splits", "2021-08-02", "2026-09-24", cutoff, pineIssueTerms{})
		if cutoff < stamp.UnixMilli() && err == nil || cutoff == stamp.UnixMilli() && (err != nil || len(factors) != 0) {
			t.Fatalf("wrong cancellation boundary (%d): %v, %v", cutoff, factors, err)
		}
	}
	if err = tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}

	const irisSplits = "/pine-data/TPEX:8084?function=splits&field=numerator&end="
	call(irisSplits+"2026-09-23", 422)
	const wenGross = "/pine-data/TWSE:1529?function=dividends&field=gross&end="
	const wenSplits = "/pine-data/TWSE:1529?function=splits&field=numerator&end="
	events(call(wenSplits+"2024-07-25", 200)["items"], 107, 517)
	events(call(wenGross+"2024-07-25", 200)["items"], float64(float32(0.2)), 0.25)
	opened, _ := time.Parse(time.RFC3339, "2024-07-26T09:00:00+08:00")
	for _, query := range []string{wenGross, wenSplits} {
		rows := call(query+"2024-07-26", 200)["items"].([]any)
		if len(rows) != 3 || rows[2].(map[string]any)["time"] != float64(opened.UnixMilli()) {
			t.Fatalf("expected deferred ex-date opening: %v", rows)
		}
	}
	self := map[string]*results{
		"TWSE:3321": rights["TWSE:3321"],
		"TWSE:1529": {
			Numerator:   call(wenSplits+site.Cutoff, 200)["items"],
			Denominator: call("/pine-data/TWSE_DLY:1529?function=splits&field=denominator&end="+site.Cutoff, 200)["items"],
			Gross:       call(wenGross+site.Cutoff, 200)["items"],
		},
		"TPEX:8084": {
			Numerator:   call(irisSplits+site.Cutoff, 200)["items"],
			Denominator: call("/pine-data/TPEX:8084?function=splits&field=denominator&end="+site.Cutoff, 200)["items"],
			Gross:       call("/pine-data/TPEX:8084?function=dividends&field=gross&end="+site.Cutoff, 200)["items"],
			Defaults:    []any{},
			Splits:      call(iris+site.Cutoff+"&mode=splits", 200)["items"],
			Dividends:   call(iris+site.Cutoff+"&mode=dividends", 200)["items"],
		},
	}
	self["TWSE:3321"].Gross = call("/pine-data/TWSE:3321?function=dividends&field=gross&end="+site.Cutoff, 200)["items"]
	events(self["TPEX:8084"].Numerator)
	events(self["TPEX:8084"].Denominator)
	events(self["TPEX:8084"].Gross)
	events(self["TWSE:1529"].Numerator, 107, 517, 1029, 1097)
	events(self["TWSE:1529"].Denominator, 100, 500, 1000, 1000)
	events(self["TWSE:1529"].Gross, float64(float32(0.2)), 0.25, float64(float32(0.3)),
		float64(float32(0.05))+float64(float32(0.15)), float64(float32(0.3))+float64(float32(0.2)))
	record, err = json.Marshal(self)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("PINE_SELF_ACTIONS_API %s", record)
}
