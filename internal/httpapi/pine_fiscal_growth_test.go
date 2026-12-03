package httpapi

import (
	"compress/gzip"
	"encoding/csv"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPineTaiwanFiscalGrowth(t *testing.T) {
	f := recoverySetup(t)
	end := seedPineStatementSnapshot(t, f, "", "pine-site-taiwan-fiscal-growth-20261129-inputs.json.gz")
	fields := []string{"TOTAL_REVENUE", "EARNINGS_PER_SHARE_BASIC", "EARNINGS_PER_SHARE_DILUTED",
		"REVENUE_ONE_YEAR_GROWTH", "EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH", "EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH"}
	query := func(ticker, field, period, cutoff string) pineBalanceQuery {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
			"?function=financial&field="+field+"&period="+period+"&end="+cutoff, nil)
		return pineBalanceQuery{ticker, field, period, cutoff, status, body}
	}
	var results []pineBalanceQuery
	for _, ticker := range []string{"TWSE_DLY:2330", "TWSE_DLY:2317", "TPEX:6488", "TWSE_DLY:0050", "TPEX:5425"} {
		for _, period := range []string{"FQ", "FH", "FY", "TTM"} {
			for _, field := range fields {
				results = append(results, query(ticker, field, period, end))
			}
		}
	}
	for _, cutoff := range []string{"2026-11-12", "2026-11-13"} {
		for _, field := range fields[3:] {
			results = append(results, query("TWSE:2330", field, "FQ", cutoff))
		}
	}
	if dest := os.Getenv("PINE_FISCAL_GROWTH_CAPTURE"); dest != "" {
		writeBalanceQueries(t, dest, results)
		return
	}
	assertBalanceQuerySnapshot(t, "pine-site-taiwan-fiscal-growth-20261129-after.json.gz", results)
	for _, field := range fields[3:] {
		before := query("TWSE:2330", field, "FQ", "2026-11-12")
		after := query("TWSE_DLY:2330", field, "FQ", "2026-11-13")
		p, ok1 := before.Body["items"].([]any)
		q, ok2 := after.Body["items"].([]any)
		if !ok1 || !ok2 || after.Body["unit"] != "percent" || len(q) != len(p)+1 || !reflect.DeepEqual(p, q[:len(p)]) {
			t.Fatalf("%s did not respect the filing date: %+v / %+v", field, before, after)
		}
	}
	for _, ticker := range []string{"TWSE_DLY:2330", "TWSE_DLY:0050"} {
		got := query(ticker, fields[5], "TTM", end)
		want := "Symbol resolve error: FUND:TWSE_DLY;" + ticker[9:] + ";" + fields[5] + "_TTM"
		if got.Status != 404 || got.Body["error"] != want {
			t.Fatalf("strict diluted TTM: %+v", got)
		}
	}
}

// These archived requests also use the statement and EPS period queries.
// Exercise them through the authenticated endpoint on the same captured
// seven issuers before accepting earlier financial evidence on this revision.
func TestPineTaiwanFiscalGrowthFinancialRegression(t *testing.T) {
	f := recoverySetup(t)
	seedPineStatementSnapshot(t, f, "", "pine-site-taiwan-fiscal-growth-20261129-regression-inputs.json.gz")
	halfYears := historicalHalfYearExpectations(t)
	equity := reviewedQuarterlyEquity(t)
	var results []pineBalanceQuery
	for _, reference := range []struct {
		name  string
		count int
	}{{"regressions", 462}, {"after", 136}} {
		file, err := os.Open("../../testdata/pine-site-taiwan-book-value-20261129-" + reference.name + ".json.gz")
		if err != nil {
			t.Fatal(err)
		}
		reader, err := gzip.NewReader(file)
		if err != nil {
			file.Close()
			t.Fatal(err)
		}
		var previous []pineBalanceQuery
		err = json.NewDecoder(reader).Decode(&previous)
		reader.Close()
		file.Close()
		if err != nil || len(previous) != reference.count {
			t.Fatalf("invalid %s reference: %d requests, %v", reference.name, len(previous), err)
		}
		for _, q := range previous {
			// Only replace the independently captured changed request, with
			// the same ticker, field, fiscal period and analysis cutoff.
			canonical := strings.Replace(q.Ticker, "TWSE_DLY:", "TWSE:", 1)
			if update, ok := halfYears[[4]string{canonical, q.Field, q.Period, q.End}]; ok {
				q.Status, q.Body = update.Status, update.Body
			}
			q = withReviewedQuarterlyEquity(t, q, equity)
			status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+q.Ticker+
				"?function=financial&field="+q.Field+"&period="+q.Period+"&end="+q.End, nil)
			current := pineBalanceQuery{q.Ticker, q.Field, q.Period, q.End, status, body}
			if (status != q.Status || !reflect.DeepEqual(body, q.Body) && !reflect.DeepEqual(withMillionsPrecision(current), withMillionsPrecision(q)) &&
				!withGenericHistory(current, q) && !withoutQuarterlyHalves(current, q)) && !withNewlyMappedField(current, q) {
				// Report every changed request, not only the first.
				t.Errorf("%s %s/%s through %s: %d, expected %d", q.Ticker, q.Field, q.Period, q.End, status, q.Status)
			}
			results = append(results, pineBalanceQuery{q.Ticker, q.Field, q.Period, q.End, status, body})
		}
	}
	if output := os.Getenv("PINE_FISCAL_REGRESSION_CAPTURE"); output != "" {
		writeBalanceQueries(t, output, results)
	} else {
		assertBalanceQuerySnapshot(t, pineFHAccountSnapshot+"-regressions.json.gz", results, equity)
	}
}

// Feed the exported operand values to the real endpoint in an isolated
// database. These verify the signed calculation; they do not establish the
// site's independent coverage of these issuers or their release timestamps.
func TestPineTaiwanFiscalGrowthSigned(t *testing.T) {
	f := recoverySetup(t)
	var responses []pineBalanceQuery
	type quarter struct {
		Date, TradingDay, Basic, Diluted string
	}
	for _, code := range []string{"2409", "3481", "2002"} {
		p := "../../testdata/pine-tv-taiwan-fiscal-growth-20261129-sign-" + code + "-1W.csv.gz"
		file, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		z, err := gzip.NewReader(file)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := csv.NewReader(z).ReadAll()
		z.Close()
		file.Close()
		if err != nil || len(raw) != 301 {
			t.Fatalf("%s: invalid native CSV: %v", code, err)
		}
		quarters := []quarter{}
		expected := map[string][]string{}
		// Ordinal zero is seeded with a pre-window report of unknown date.
		for _, record := range raw[2:] {
			msg := strings.Split(record[1], "|")
			if len(msg) != 9 || msg[1] != "TWSE:"+code || msg[2] != "1W" {
				t.Fatal("unexpected signed comparison", record)
			}
			if msg[5] == "~" && msg[7] == "~" {
				continue
			}
			start, err := time.Parse(time.RFC3339, record[0])
			if err != nil {
				t.Fatal(err)
			}
			year, month, _ := start.Date()
			lastMonth := (int(month) + 2) / 3 * 3
			end := time.Date(year, time.Month(lastMonth)+1, 0, 9, 0, 0, 0, start.Location())
			if end.Before(start) || end.Sub(start) >= 7*24*time.Hour {
				t.Fatal("fiscal quarter end is outside the native update week", record[0])
			}
			quarters = append(quarters, quarter{end.Format(time.DateOnly), start.Format(time.DateOnly), msg[5], msg[7]})
			expected[end.Format(time.DateOnly)] = []string{msg[6], msg[8]}
		}
		b, err := json.Marshal(quarters)
		if err != nil {
			t.Fatal(err)
		}
		f.sql(t, "INSERT INTO instruments(symbol,name,market,kind) VALUES ($1,$1,'twse','stock')", code)
		const facts = ` FROM jsonb_to_recordset($2) q("Date" date,"TradingDay" date,"Basic" numeric,"Diluted" numeric)`
		f.sql(t, `INSERT INTO prices(symbol,date,close,volume,market,source,revision)
			SELECT $1,"TradingDay",10,100,'twse','native-operand-test',1`+facts, code, b)
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			SELECT 'TaiwanStockFinancialStatements',$1,"Date",k,jsonb_build_object('stock_id',$1::text,'date',"Date",'type',k,'value',v),1`+facts+`
			CROSS JOIN LATERAL (VALUES ('EPS',"Basic"),('DilutedEPS',"Diluted")) AS e(k,v)`, code, b)
		f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
			SELECT dataset,symbol,date,record_key,date+1,date+1,'https://example.com/native-operand-test',
				'{"period_months":3,"fiscal_year_end_month":12}',revision FROM dataset_records WHERE symbol=$1`, code)
		for column, field := range []string{"EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH", "EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH"} {
			q := f.pineBalanceQuery(t, "TWSE:"+code, field, "FQ", "2026-11-27")
			points, ok := q.Body["items"].([]any)
			if !ok || len(quarters) != 23 {
				t.Fatalf("%s/%s: unexpected fiscal observations: %+v", code, field, q)
			}
			responses = append(responses, q)
			values := make(map[string]any)
			for _, raw := range points {
				point := raw.(map[string]any)
				date := time.UnixMilli(int64(point["time"].(float64))).UTC().Format(time.DateOnly)
				values[date] = point["value"]
			}
			for _, period := range quarters[4:] {
				raw, exists := values[period.TradingDay]
				value, numeric := raw.(float64)
				want := expected[period.Date][column]
				if want == "~" && !exists {
					continue
				}
				target, err := strconv.ParseFloat(want, 64)
				if !numeric || err != nil || math.Round(value*1e8)/1e8 != target {
					t.Fatalf("%s/%s %s: got %v, native %s", code, field, period.Date, raw, want)
				}
			}
			t.Logf("%s/%s: %d native year-over-year pairs", code, field, len(quarters)-4)
		}
	}
	if dest := os.Getenv("PINE_FISCAL_SIGNED_CAPTURE"); dest != "" {
		writeBalanceQueries(t, dest, responses)
	} else {
		assertBalanceQuerySnapshot(t, "pine-site-taiwan-fiscal-growth-20261129-native-operands.json.gz", responses)
	}
}

func TestPineTaiwanFiscalGrowthPeriodAndCutoff(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('9123','成長率測試','twse','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			SELECT 'TaiwanStockFinancialStatements','9123',d,'revenue',jsonb_build_object(
				'stock_id','9123','date',d,'type','Revenue','value',v),1 FROM (VALUES
				(date '2023-02-28',100),(date '2023-08-31',0),(date '2024-02-29',150),
				(date '2024-05-31',85),(date '2024-08-31',30),(date '2025-02-28',180)) r(d,v);
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
			SELECT symbol,date,10,100,'twse','test',1 FROM dataset_records WHERE symbol='9123'`)
	read := func(end string) pineBalanceQuery {
		return f.pineBalanceQuery(t, "TWSE:9123", "REVENUE_ONE_YEAR_GROWTH", "FQ", end)
	}
	if q := read("2022-12-31"); q.Status != 200 || len(q.Body["items"].([]any)) != 0 {
		t.Fatalf("before the site's first statement: %+v", q)
	}
	if q := read("2025-05-30"); q.Status != 422 {
		t.Fatalf("a statement without any release evidence must not produce growth: %+v", q)
	}
	f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,date+20,date+20,'https://example.com/financial-test',
			'{"period_months":3,"fiscal_year_end_month":2}',revision FROM dataset_records WHERE symbol='9123'`)
	before := read("2025-03-19").Body["items"].([]any)
	after := read("2025-03-20").Body["items"].([]any)
	if len(before) != 4 || len(after) != 5 || !reflect.DeepEqual(before, after[:4]) {
		t.Fatalf("wrong publication cutoff: %v / %v", before, after)
	}
	if after[2].(map[string]any)["value"] != float64(50) || after[3].(map[string]any)["value"] != nil ||
		after[4].(map[string]any)["value"] != float64(20) {
		t.Fatalf("non-December year end, missing prior-year quarter or leap day: %v", after)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,'conflict',jsonb_set(payload,'{value}','155'),1 FROM dataset_records
		WHERE symbol='9123' AND date='2024-02-29';
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,period,'conflict',published_at,available_at,source_url,evidence,revision
		FROM research_publications WHERE symbol='9123' AND period='2024-02-29'`)
	if q := read("2025-03-20"); q.Status != 422 {
		t.Fatalf("conflicting amounts must not produce an apparently valid percentage: %+v", q)
	}
}
