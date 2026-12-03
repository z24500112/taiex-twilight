package httpapi

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

func TestPineTSMCCommonShares(t *testing.T) {
	balances, err := os.ReadFile("../../testdata/pine-site-taiwan-common-shares-20261128-balances.json")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("../../testdata/pine-site-taiwan-common-shares-20261128-after.json")
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct {
		Queries []struct {
			Ticker, Period, End string
			Status              int
			Body                map[string]any
		}
	}
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind)
		VALUES ('2330','台積電','twse','stock'), ('0050','元大台灣50','twse','etf')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockBalanceSheet','2330',b.period,r.key,r.payload,r.revision
		FROM jsonb_to_recordset($1) AS b(period date,records jsonb)
		CROSS JOIN LATERAL jsonb_to_recordset(b.records) AS r(key text,payload jsonb,revision bigint)`, json.RawMessage(balances))
	f.sql(t, `INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT '2330',price_date,1,1,'twse','site-trading-date',1
		FROM jsonb_to_recordset($1) AS b(price_date date)`, json.RawMessage(balances))
	read := func(ticker, period, end string) (int, map[string]any) {
		t.Helper()
		return otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
			"?function=financial&field=TOTAL_SHARES_OUTSTANDING&period="+period+"&end="+end, nil)
	}
	seen := 0
	for _, query := range snapshot.Queries {
		if query.Ticker != "TWSE_DLY:2330" && query.Ticker != "TWSE_DLY:0050" {
			continue
		}
		status, actual := read(query.Ticker, query.Period, query.End)
		if status != query.Status || !reflect.DeepEqual(actual, query.Body) {
			t.Fatalf("%s/%s through %s: %d %+v, want %d %+v", query.Ticker, query.Period, query.End, status, actual, query.Status, query.Body)
		}
		seen++
	}
	if seen != 6 {
		t.Fatalf("matched %d API requests, want 6", seen)
	}
	status, _ := read("TWSE_DLY:0050", "FY", "2026-11-27")
	if status != 422 {
		t.Fatalf("unmapped ETF annual series returned %d", status)
	}
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','1'),revision=revision+1
		WHERE symbol='2330' AND date='2026-09-30' AND payload->>'type'='NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'`)
	afterStatus, changed := read("TWSE:2330", "FQ", "2026-11-27")
	beforeStatus, beforeFiling := read("TWSE:2330", "FQ", "2026-11-12")
	items, ok := changed["items"].([]any)
	if beforeStatus != 200 || afterStatus != 200 || !ok || len(items) != 20 || !reflect.DeepEqual(items, beforeFiling["items"]) {
		t.Fatal("the API used a quarter whose treasury count disagreed with its filing")
	}
}
