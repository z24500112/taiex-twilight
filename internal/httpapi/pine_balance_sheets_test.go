package httpapi

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

type pineBalanceQuery struct {
	Ticker string         `json:"ticker"`
	Field  string         `json:"field"`
	Period string         `json:"period"`
	End    string         `json:"end"`
	Status int            `json:"status"`
	Body   map[string]any `json:"body"`
}

func (f *recoveryFixture) pineBalanceQuery(t *testing.T, ticker, field, period, end string) pineBalanceQuery {
	t.Helper()
	status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
		"?function=financial&field="+field+"&period="+period+"&end="+end, nil)
	if status != 200 && status != 422 {
		t.Fatalf("%s/%s/%s: HTTP %d %v", ticker, field, period, status, body)
	}
	return pineBalanceQuery{ticker, field, period, end, status, body}
}

// withMillionsPrecision rounds a financial response's currency amounts the
// way the API now plots a provider statement's amounts: the double nearest
// the amount in millions, times a million. Archived responses that predate
// that rule compare equal when they differ from it only in those last bits.
func withMillionsPrecision(q pineBalanceQuery) pineBalanceQuery {
	if q.Body == nil || q.Body["unit"] != "TWD" {
		return q
	}
	items, ok := q.Body["items"].([]any)
	if !ok {
		return q
	}
	body := map[string]any{}
	for k, v := range q.Body {
		body[k] = v
	}
	rounded := make([]any, len(items))
	for i, item := range items {
		point, ok := item.(map[string]any)
		value, numeric := point["value"].(float64)
		if !ok || !numeric {
			rounded[i] = item
			continue
		}
		copy := map[string]any{}
		for k, v := range point {
			copy[k] = v
		}
		copy["value"] = value / 1_000_000 * 1_000_000
		rounded[i] = copy
	}
	body["items"] = rounded
	q.Body = body
	return q
}

// withGenericHistory reports whether a curated issuer's response adds only the quarters
// that its curated filings do not cover (pineWithGenericHistory, and the ratios
// computed from those fields) to an archived response: every archived point
// appears unchanged and in order.
func withGenericHistory(result, prior pineBalanceQuery) bool {
	curated := strings.HasSuffix(result.Ticker, ":2330") || strings.HasSuffix(result.Ticker, ":2317") || strings.HasSuffix(result.Ticker, ":6488")
	if !curated || result.Status != 200 || prior.Status != 200 {
		return false
	}
	current, ok1 := result.Body["items"].([]any)
	archived, ok2 := prior.Body["items"].([]any)
	if !ok1 || !ok2 || len(current) <= len(archived) {
		return false
	}
	next := 0
	for _, point := range current {
		if next < len(archived) && reflect.DeepEqual(point, archived[next]) {
			next++
		}
	}
	for key, value := range prior.Body {
		if key != "items" && !reflect.DeepEqual(result.Body[key], value) {
			return false
		}
	}
	return next == len(archived)
}

// withoutQuarterlyHalves reports whether a FH response only drops points of an
// archived response, the half years of a quarterly reporter
// (pineWithoutQuarterlyHalves): the kept points appear unchanged and in order.
func withoutQuarterlyHalves(result, prior pineBalanceQuery) bool {
	if result.Period != "FH" || result.Status != 200 || prior.Status != 200 {
		return false
	}
	current, ok1 := result.Body["items"].([]any)
	archived, ok2 := prior.Body["items"].([]any)
	if !ok1 || !ok2 || len(current) >= len(archived) {
		return false
	}
	next := 0
	for _, point := range archived {
		if next < len(current) && reflect.DeepEqual(point, current[next]) {
			next++
		}
	}
	for key, value := range prior.Body {
		if key != "items" && !reflect.DeepEqual(result.Body[key], value) {
			return false
		}
	}
	return next == len(current)
}

// withNewlyMappedField reports whether a request the archive answered as an
// unmapped field now reads a field computed from other fields
// (pineIssuerFieldDefinition), or whether an issuer without curated statements
// has the fiscal years of basic earnings per share that the archive had none of.
func withNewlyMappedField(result, prior pineBalanceQuery) bool {
	_, computed := pineIssuerFieldDefinition(result.Field, result.Period)
	if !computed || result.Status != 200 {
		return false
	}
	if prior.Status == 200 {
		archived, _ := prior.Body["items"].([]any)
		current, _ := result.Body["items"].([]any)
		return result.Ticker == "TPEX:5425" && result.Field == "EARNINGS_PER_SHARE_BASIC" && result.Period == "FY" &&
			len(archived) == 0 && len(current) > 0 && result.Body["unit"] == prior.Body["unit"]
	}
	message, _ := prior.Body["error"].(string)
	return prior.Status == 422 &&
		(message == "此財報欄位或會計期間尚未對應本站資料" || message == "此商品的普通股權益與期末股本尚未對應本站財報")
}

func writeBalanceQueries(t *testing.T, path string, queries []pineBalanceQuery) {
	t.Helper()
	raw, err := json.Marshal(queries)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(raw, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
}

func assertBalanceQuerySnapshot(t *testing.T, name string, queries []pineBalanceQuery, reviews ...map[[4]string]pineBalanceQuery) {
	t.Helper()
	file, err := os.Open("../../testdata/" + name)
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
	if err := json.NewDecoder(reader).Decode(&expected); err != nil || len(expected) != len(queries) {
		t.Fatal("invalid API reference", err)
	}
	for i, result := range queries {
		prior := expected[i]
		for _, review := range reviews {
			prior = withReviewedQuarterlyEquity(t, prior, review)
		}
		if !reflect.DeepEqual(result, prior) && !reflect.DeepEqual(withMillionsPrecision(result), withMillionsPrecision(prior)) &&
			!withGenericHistory(result, prior) && !withoutQuarterlyHalves(result, prior) && !withNewlyMappedField(result, prior) &&
			!withRestatedEarnings(result, prior) {
			// Report every changed request, not only the first.
			t.Errorf("API differs for %s/%s/%s at %s", result.Ticker, result.Field, result.Period, result.End)
		}
	}
}

// Materialize the site's captured inputs for the authenticated chart endpoint.
func pineBalanceSheetSnapshot(t *testing.T) (*recoveryFixture, string) {
	t.Helper()
	f := recoverySetup(t)
	return f, seedPineBalanceSheets(t, f, "")
}

func seedPineBalanceSheets(t *testing.T, f *recoveryFixture, symbol string) string {
	t.Helper()
	return seedPineStatementSnapshot(t, f, symbol, "pine-site-taiwan-balance-sheets-20261128-inputs.json.gz")
}

func seedPineStatementSnapshot(t *testing.T, f *recoveryFixture, symbol, file string) string {
	t.Helper()
	input, err := os.Open("../../testdata/" + file)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	reader, err := gzip.NewReader(input)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var site struct {
		Cutoff                       string
		Instruments, Records, Prices json.RawMessage
		MarketPeriods                json.RawMessage `json:"market_periods"`
		Publications                 []json.RawMessage
		Overrides                    int `json:"registered_overrides"`
	}
	if err := json.NewDecoder(reader).Decode(&site); err != nil {
		t.Fatal(err)
	}
	if len(site.Publications) != 0 || site.Overrides != 0 || site.Cutoff != "2026-11-27" {
		t.Fatal("the captured publication or override configuration has changed")
	}
	const selected = ` WHERE $2='' OR symbol=$2`
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) SELECT symbol,name,market,kind FROM jsonb_to_recordset($1) i(symbol text,name text,market text,kind text)`+selected, site.Instruments, symbol)
	f.sql(t, `INSERT INTO market_periods(symbol,market,from_date,to_date,source)
		SELECT symbol,market,from_date,to_date,'site' FROM jsonb_to_recordset($1) p(symbol text,market text,from_date date,to_date date)`+selected, site.MarketPeriods, symbol)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,record_key,payload,revision FROM jsonb_to_recordset($1)
		r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint)`+selected, site.Records, symbol)
	f.sql(t, `INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT symbol,date,close,volume,market,'site',1 FROM jsonb_to_recordset($1)
		p(symbol text,date date,close numeric,volume bigint,market text)`+selected, site.Prices, symbol)
	return site.Cutoff
}

func TestPineTaiwanBalanceSheets(t *testing.T) {
	f, cutoff := pineBalanceSheetSnapshot(t)
	var native struct{ Fields []string }
	raw, err := os.ReadFile("../../testdata/pine-tv-taiwan-balance-sheets-20261128.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &native); err != nil || len(native.Fields) != 16 {
		t.Fatal("invalid native balance-sheet fields", err)
	}
	var queries []pineBalanceQuery
	read := func(ticker, field, period, end string) {
		t.Helper()
		queries = append(queries, f.pineBalanceQuery(t, ticker, field, period, end))
	}
	for _, ticker := range []string{"TWSE:2330", "TWSE:2317", "TPEX:6488", "TWSE:0050"} {
		for _, period := range []string{"FQ", "FY", "FH"} {
			for _, field := range native.Fields {
				read(ticker, field, period, cutoff)
			}
		}
	}
	for _, end := range []string{"2026-11-12", "2026-11-13"} {
		read("TWSE:2330", "CASH_N_EQUIVALENTS", "FQ", end)
	}
	if path := os.Getenv("PINE_BALANCE_SHEET_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, queries)
		return
	}
	assertBalanceQuerySnapshot(t, pineFHAccountSnapshot+"-balances.json.gz", queries, reviewedQuarterlyEquity(t))
	beforeRelease := queries[len(queries)-2].Body["items"].([]any)
	onRelease := queries[len(queries)-1].Body["items"].([]any)
	// The provider quarters before TSMC's curated filings come first.
	if len(onRelease) != len(beforeRelease)+1 ||
		onRelease[len(onRelease)-1].(map[string]any)["value"] != float64(3621893991000) {
		t.Fatal("2026 Q3 cash must become visible on the date of its verified release")
	}
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','3621893991001'), revision=revision+1
		WHERE symbol='2330' AND date='2026-09-30' AND payload->>'type'='CashAndCashEquivalents'`)
	read("TWSE_DLY:2330", "CASH_N_EQUIVALENTS", "FQ", cutoff)
	if !reflect.DeepEqual(queries[len(queries)-1].Body["items"], beforeRelease) {
		t.Fatal("a new cash revision reused the release evidence for the old amount")
	}
	// A six-month balance of a quarterly reporter is not a FH value: TSMC's FH
	// fields are na in TradingView (v6 financial probes of 2026-12-03).
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES ('TaiwanStockBalanceSheet','2330','2026-06-30','qa-half-year','{"type":"CashAndCashEquivalents","value":71}',1);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		VALUES ('TaiwanStockBalanceSheet','2330','2026-06-30','qa-half-year','2026-10-20T09:00:00+08','2026-10-20T09:00:00+08',
			'https://example.com/half-year-test','{"period_months":6,"fiscal_year_end_month":12}',1)`)
	read("TWSE:2330", "CASH_N_EQUIVALENTS", "FH", "2026-10-19")
	read("TWSE:2330", "CASH_N_EQUIVALENTS", "FH", "2026-10-20")
	prior := queries[len(queries)-2].Body["items"].([]any)
	released := queries[len(queries)-1].Body["items"].([]any)
	if len(prior) != 0 || len(released) != 0 {
		t.Fatal("a quarterly reporter's six-month cash became a FH value", released)
	}
}

func TestPineTaiwanBalanceComponents(t *testing.T) {
	f, cutoff := pineBalanceSheetSnapshot(t)
	var queries []pineBalanceQuery
	for _, ticker := range []string{"TWSE:2330", "TWSE:2317", "TPEX:6488"} {
		for _, period := range []string{"FQ", "FY"} {
			for _, field := range []string{"CASH_N_EQUIVALENTS", "CASH_N_SHORT_TERM_INVEST", "TOTAL_INVENTORY", "ADDITIONAL_PAID_IN_CAPITAL", "RETAINED_EARNINGS", "PPE_TOTAL_NET"} {
				queries = append(queries, f.pineBalanceQuery(t, ticker, field, period, cutoff))
			}
		}
	}
	if path := os.Getenv("PINE_BALANCE_COMPONENT_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, queries)
		return
	}
	assertBalanceQuerySnapshot(t, "pine-site-taiwan-financial-precision-20261128-components.json.gz", queries)
	// MOPS summaries can precede the full notes. Their earlier dates do not
	// establish the issuer's restricted deposits or share premium.
	for _, check := range []struct {
		ticker, field, before, published string
		latest                           float64
	}{
		{"TWSE_DLY:2317", "CASH_N_EQUIVALENTS", "2026-11-15", "2026-11-16", 888269685000},
		{"TPEX:6488", "CASH_N_EQUIVALENTS", "2026-11-05", "2026-11-06", 122591331000},
		{"TWSE:2330", "ADDITIONAL_PAID_IN_CAPITAL", "2026-11-12", "2026-11-13", 27102861000},
	} {
		prior := f.pineBalanceQuery(t, check.ticker, check.field, "FQ", check.before).Body["items"].([]any)
		onDate := f.pineBalanceQuery(t, check.ticker, check.field, "FQ", check.published).Body["items"].([]any)
		if len(onDate) != len(prior)+1 || !reflect.DeepEqual(onDate[:len(prior)], prior) ||
			onDate[len(prior)].(map[string]any)["value"] != check.latest {
			t.Fatalf("%s %s did not first appear on %s", check.ticker, check.field, check.published)
		}
	}
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','888099656001'),revision=revision+1
		WHERE symbol='2317' AND date='2026-09-30' AND payload->>'type'='CashAndCashEquivalents'`)
	for _, field := range []string{"CASH_N_EQUIVALENTS", "CASH_N_SHORT_TERM_INVEST"} {
		prior := f.pineBalanceQuery(t, "TWSE:2317", field, "FQ", "2026-11-15").Body["items"]
		current := f.pineBalanceQuery(t, "TWSE:2317", field, "FQ", cutoff).Body["items"]
		if !reflect.DeepEqual(prior, current) {
			t.Fatalf("%s reused a filing after the site's reconciled balance changed", field)
		}
	}
}
