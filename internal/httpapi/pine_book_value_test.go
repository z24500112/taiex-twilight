package httpapi

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestPineTaiwanBookValue(t *testing.T) {
	f, cutoff := pineBalanceSheetSnapshot(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('2412','中華電','twse','stock'),('2881','富邦金','twse','stock'),('5425','台半','tpex','stock')`)
	const prefix = "../../testdata/pine-site-taiwan-book-value-20261129-"
	records, err := os.ReadFile(prefix + "balances.json")
	if err != nil {
		t.Fatal(err)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,record_key,payload,revision FROM jsonb_to_recordset($1)
		r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint)`, json.RawMessage(records))
	file, err := os.Open(prefix + "after.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var expected []pineBalanceQuery
	if err := json.NewDecoder(reader).Decode(&expected); err != nil {
		t.Fatal(err)
	}
	read := func(ticker, field, period, end string) (int, map[string]any) {
		t.Helper()
		return otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+"?function=financial&field="+field+"&period="+period+"&end="+end, nil)
	}
	checked := 0
	var responses []pineBalanceQuery
	halfYears := historicalHalfYearExpectations(t)
	for _, q := range expected {
		if q.Field != "BOOK_VALUE_PER_SHARE" && q.Field != "COMMON_EQUITY_TOTAL" {
			continue
		}
		key := [4]string{strings.Replace(q.Ticker, "TWSE_DLY:", "TWSE:", 1), q.Field, q.Period, q.End}
		if current, ok := halfYears[key]; ok {
			q.Status, q.Body = current.Status, current.Body
		}
		status, body := read(q.Ticker, q.Field, q.Period, q.End)
		current := pineBalanceQuery{q.Ticker, q.Field, q.Period, q.End, status, body}
		if (status != q.Status || !reflect.DeepEqual(body, q.Body)) && !withGenericHistory(current, q) && !withNewlyMappedField(current, q) {
			t.Fatalf("%s %s/%s through %s: %d %+v, want %d %+v", q.Ticker, q.Field, q.Period, q.End, status, body, q.Status, q.Body)
		}
		checked++
		responses = append(responses, pineBalanceQuery{q.Ticker, q.Field, q.Period, q.End, status, body})
	}
	if checked != 73 {
		t.Fatalf("checked %d financial requests", checked)
	}
	if path := os.Getenv("PINE_FH_ACCOUNT_BOOK_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, responses)
	} else {
		assertBalanceQuerySnapshot(t, pineFHAccountSnapshot+"-book.json.gz", responses)
	}
	if status, _ := read("TWSE:DOESNOTEXIST", "BOOK_VALUE_PER_SHARE", "FQ", cutoff); status != 404 {
		t.Fatalf("unknown stock returned HTTP %d", status)
	}
	// The disclosed ordinary conversion rights reconcile Hon Hai's year-end
	// capital. A conflicting ordinary-share record must invalidate that period.
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}',to_jsonb((payload->>'value')::numeric+1))
		WHERE symbol='2317' AND date='2025-12-31' AND dataset='TaiwanStockBalanceSheet' AND payload->>'type'='OrdinaryShare'`)
	// The equity of 2021, before the first filing, is the provider's
	// (TradingView's 1,380,457,310,000); the fixture has no share count for it.
	for field, years := range map[string]int{"BOOK_VALUE_PER_SHARE": 3, "COMMON_EQUITY_TOTAL": 4} {
		status, body := read("TWSE_DLY:2317", field, "FY", cutoff)
		if status != 200 {
			t.Fatalf("%s: %d %+v", field, status, body)
		}
		rows := body["items"].([]any)
		if len(rows) != years || rows[len(rows)-1].(map[string]any)["time"].(float64) >= 1767157200000 {
			t.Fatalf("%s used a conflicting capital balance: %+v", field, rows)
		}
	}
}
