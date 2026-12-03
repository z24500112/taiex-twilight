package httpapi

import (
	"crypto/sha256"
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"
)

// Replay the public endpoint with the site's existing rows in a test schema.
func TestPineMOPSFinancialFilings(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/pine-site-taiwan-financial-filings-20261125.json")
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct {
		Cutoff               string
		Records, Prices      json.RawMessage
		ExistingPublications int `json:"existing_publications"`
		RegisteredOverrides  int `json:"registered_overrides"`
	}
	if err = json.Unmarshal(raw, &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Cutoff != "2026-11-24" || snapshot.ExistingPublications != 0 || snapshot.RegisteredOverrides != 0 {
		t.Fatal("unexpected site source configuration")
	}
	type financialSeries struct{ Ticker, Field, Period, Unit string }
	readRequests := func(file string) []financialSeries {
		t.Helper()
		manifest, err := os.ReadFile("../../testdata/" + file)
		if err != nil {
			t.Fatal(err)
		}
		var requests struct{ Series []financialSeries }
		if err := json.Unmarshal(manifest, &requests); err != nil {
			t.Fatal(err)
		}
		return requests.Series
	}
	requests := readRequests("pine-tv-taiwan-financial-filings-20261125.json")
	epsRequests := readRequests("pine-tv-taiwan-eps-components-20261125.json")
	gwcRequests := readRequests("pine-tv-taiwan-gwc-costs-20261125.json")
	sharesRequests := readRequests("pine-tv-taiwan-share-basis-20261125.json")
	sharesRaw, err := os.ReadFile("../../testdata/pine-site-taiwan-share-basis-20261125.json")
	if err != nil {
		t.Fatal(err)
	}
	var sharesSnapshot struct{ Records json.RawMessage }
	if err := json.Unmarshal(sharesRaw, &sharesSnapshot); err != nil {
		t.Fatal(err)
	}
	gwcRaw, err := os.ReadFile("../../testdata/pine-site-taiwan-gwc-costs-20261125.json")
	if err != nil {
		t.Fatal(err)
	}
	var gwcSnapshot struct{ Records, Prices json.RawMessage }
	if err := json.Unmarshal(gwcRaw, &gwcSnapshot); err != nil {
		t.Fatal(err)
	}

	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('2317','Hon Hai','twse','stock'),('6488','GlobalWafers','tpex','stock')`)
	for _, records := range []json.RawMessage{snapshot.Records, gwcSnapshot.Records, sharesSnapshot.Records} {
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,record_key,payload,revision FROM jsonb_to_recordset($1)
		AS r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint)`, records)
	}
	// GlobalWafers' research and development expenses read the MOPS income
	// statements (twstock mops-income), like any issuer's.
	mopsRaw, err := os.ReadFile("../../testdata/pine-site-taiwan-gwc-mops-income-20261204.json")
	if err != nil {
		t.Fatal(err)
	}
	var mopsSnapshot struct{ Records json.RawMessage }
	if err := json.Unmarshal(mopsRaw, &mopsSnapshot); err != nil {
		t.Fatal(err)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,record_key,payload,revision FROM jsonb_to_recordset($1)
		AS r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint)`, mopsSnapshot.Records)
	for _, prices := range []json.RawMessage{snapshot.Prices, gwcSnapshot.Prices} {
		f.sql(t, `INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT symbol,date,close,volume,market,'site-snapshot',1 FROM jsonb_to_recordset($1)
		AS r(symbol text,date date,close numeric,volume bigint,market text)`, prices)
	}

	read := func(query financialSeries, end string) []pineEventPoint {
		t.Helper()
		url := "/pine-data/" + query.Ticker + "?function=financial&field=" + query.Field +
			"&period=" + query.Period + "&end=" + end
		status, response := otpHTTP(t, f.client, f.srv.URL, "GET", url, nil)
		rows, ok := response["items"].([]any)
		if status != 200 || !ok || response["unit"] != query.Unit {
			t.Fatalf("%s: status %d; response %v", url, status, response)
		}
		points := make([]pineEventPoint, 0, len(rows))
		for _, row := range rows {
			item := row.(map[string]any)
			value, ok := item["value"].(float64)
			if !ok {
				t.Fatalf("%s: missing numeric value", url)
			}
			point := pineEventPoint{Time: int64(item["time"].(float64)), Value: &value}
			if len(points) > 0 && point.Time <= points[len(points)-1].Time {
				t.Fatalf("%s: unordered series", url)
			}
			points = append(points, point)
		}
		return points
	}

	logSeries := func(tag string, queries []financialSeries, total int) {
		t.Helper()
		seen := map[financialSeries]bool{}
		for _, query := range queries {
			if seen[query] {
				continue
			}
			points := read(query, snapshot.Cutoff)
			if (len(points) == 0) != (query.Period == "FH") {
				t.Fatalf("unexpected financial coverage for %+v: %d events", query, len(points))
			}
			rawPoints, err := json.Marshal(points)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("%s %s %s %s %s %s", tag, query.Ticker, query.Field, query.Period, query.Unit, rawPoints)
			seen[query] = true
		}
		if len(seen) != total {
			t.Fatalf("expected %d financial series, got %d", total, len(seen))
		}
	}
	logSeries("PINE_MOPS_FINANCIAL_API", requests, 36)
	logSeries("PINE_ISSUER_EPS_API", epsRequests, 34)
	logSeries("PINE_GWC_COST_API", gwcRequests, 38)
	// Each quarter's MOPS amount is the research expense of the issuer's
	// filed functional-expense notes.
	var facts []struct {
		Date     string  `json:"date"`
		Research float64 `json:"research"`
	}
	if err := json.Unmarshal([]byte(pineGlobalWafersCostsJSON), &facts); err != nil {
		t.Fatal(err)
	}
	research := map[string]float64{}
	for _, point := range read(financialSeries{"TPEX:6488", "RESEARCH_AND_DEV", "FQ", "TWD"}, snapshot.Cutoff) {
		research[pineStatementPeriod(point)] = *point.Value
	}
	compared := 0
	for _, fact := range facts {
		if value, ok := research[fact.Date]; ok {
			compared++
			// The plotted amount is the double nearest the amount in millions,
			// times a million (2022 Q4: -527205000.00000006, as natively).
			if math.Round(value) != -fact.Research*1000 {
				t.Fatalf("%s research: MOPS %v, notes %v", fact.Date, value, -fact.Research*1000)
			}
		}
	}
	if compared == 0 {
		t.Fatal("no quarter compared with the notes")
	}
	logSeries("PINE_ISSUER_SHARE_API", sharesRequests, 36)
	t.Logf("PINE_MOPS_FINANCIAL_INPUT %x", sha256.Sum256(raw))
	t.Logf("PINE_MOPS_FINANCIAL_NOTES %x", sha256.Sum256([]byte(pineHonHaiNotesJSON)))
	t.Logf("PINE_ISSUER_EPS_FACTS %x", sha256.Sum256(pineIssuerEPSJSON))
	t.Logf("PINE_ISSUER_SHARE_SITE %x", sha256.Sum256(sharesRaw))
	t.Logf("PINE_ISSUER_SHARE_FACTS %x", sha256.Sum256(pineIssuerShareBasisJSON))
	t.Logf("PINE_GWC_COST_SITE %x", sha256.Sum256(gwcRaw))
	t.Logf("PINE_GWC_COST_FACTS %x", sha256.Sum256([]byte(pineGlobalWafersCostsJSON)))

	checkPoint := func(query financialSeries, end, at string, value float64) {
		t.Helper()
		last := read(query, end)
		stamp, err := time.Parse(time.RFC3339, at)
		if err != nil || len(last) == 0 {
			t.Fatalf("missing expected %+v at %s", query, at)
		}
		point := last[len(last)-1]
		if point.Time != stamp.UnixMilli() || *point.Value != value {
			t.Fatalf("%+v ending %s: got %v %v, want %s %v", query, end, point.Time, *point.Value, at, value)
		}
	}
	check := func(ticker, field, period, end, at string, value float64) {
		t.Helper()
		checkPoint(financialSeries{ticker, field, period, "TWD"}, end, at, value)
	}
	check("TWSE:2317", "TOTAL_REVENUE", "FQ", "2026-11-11", "2026-06-30T12:00:00+08:00", 2525894433000)
	check("TWSE_DLY:2317", "TOTAL_REVENUE", "FQ", "2026-11-12", "2026-09-30T12:00:00+08:00", 3015633915000)
	check("TPEX:6488", "TOTAL_REVENUE", "FQ", "2026-11-02", "2026-06-30T12:00:00+08:00", 15214310000)
	check("TPEX:6488", "TOTAL_REVENUE", "FQ", "2026-11-03", "2026-09-30T12:00:00+08:00", 14870753000)
	check("TWSE:2317", "TOTAL_REVENUE", "FY", "2026-03-16", "2025-12-31T13:00:00+08:00", 8103104763000)
	check("TPEX:6488", "TOTAL_REVENUE", "FY", "2026-03-03", "2025-12-31T13:00:00+08:00", 60597938000)
	check("TWSE:2317", "NET_INCOME", "TTM", "2026-11-12", "2026-09-30T12:00:00+08:00", 232629364000)
	check("TPEX:6488", "TOTAL_OPER_EXPENSE", "FQ", "2026-11-03", "2026-09-30T12:00:00+08:00", -13417178000)
	check("TPEX:6488", "GROSS_PROFIT", "FQ", "2026-11-05", "2026-06-30T12:00:00+08:00", 3096986000)
	check("TPEX:6488", "GROSS_PROFIT", "FQ", "2026-11-06", "2026-09-30T12:00:00+08:00", 2927809000)
	check("TPEX:6488", "COST_OF_GOODS", "FQ", "2026-11-06", "2026-09-30T12:00:00+08:00", -11942944000)
	check("TPEX:6488", "DEPRECIATION_DEPLETION", "FQ", "2023-11-08", "2023-09-28T12:00:00+08:00", 1709470000)
	check("TPEX:6488", "DEP_AMORT_EXP_INCOME_S", "FQ", "2023-11-08", "2023-09-28T12:00:00+08:00", -1758713000)
	check("TPEX:6488", "GROSS_PROFIT", "FY", "2024-02-29", "2023-12-29T13:00:00+08:00", 26220229000)
	check("TPEX:6488", "GROSS_PROFIT", "TTM", "2024-02-29", "2023-12-29T13:00:00+08:00", 26176134000)
	check("TPEX:6488", "TOTAL_ASSETS", "FQ", "2026-11-02", "2026-06-30T12:00:00+08:00", 219220426000)
	check("TPEX:6488", "TOTAL_ASSETS", "FQ", "2026-11-03", "2026-09-30T12:00:00+08:00", 301635986000)
	check("TWSE:2317", "PRETAX_INCOME", "FQ", "2026-11-15", "2026-06-30T12:00:00+08:00", 93272026000)
	check("TWSE:2317", "PRETAX_INCOME", "FQ", "2026-11-16", "2026-09-30T12:00:00+08:00", 117668826000)
	check("TWSE_DLY:2317", "TOTAL_NON_OPER_INCOME", "FQ", "2026-11-16", "2026-09-30T12:00:00+08:00", 2318377000)
	check("TWSE:2317", "TOTAL_LIABILITIES", "FQ", "2026-11-15", "2026-06-30T12:00:00+08:00", 3499091870000)
	check("TWSE:2317", "TOTAL_LIABILITIES", "FQ", "2026-11-16", "2026-09-30T12:00:00+08:00", 3987328448000)
	honHaiEPS := financialSeries{"TWSE_DLY:2317", "EARNINGS_PER_SHARE_BASIC", "FQ", "TWD/share"}
	honHaiDilutedTTM := financialSeries{"TWSE:2317", "EARNINGS_PER_SHARE_DILUTED", "TTM", "TWD/share"}
	globalWafersEPS := financialSeries{"TPEX:6488", "EARNINGS_PER_SHARE_BASIC", "FQ", "TWD/share"}
	checkPoint(honHaiEPS, "2026-11-15", "2026-06-30T12:00:00+08:00", 4.2717)
	checkPoint(honHaiEPS, "2026-11-16", "2026-09-30T12:00:00+08:00", 5.5083)
	checkPoint(honHaiEPS, "2025-03-16", "2024-09-30T12:00:00+08:00", 3.5532)
	checkPoint(honHaiEPS, "2025-03-17", "2024-12-31T13:00:00+08:00", 3.3354)
	checkPoint(honHaiEPS, "2026-03-16", "2025-12-31T13:00:00+08:00", 3.2381)
	checkPoint(honHaiEPS, "2025-05-15", "2025-03-31T12:00:00+08:00", 3.0315)
	honHaiBasicShares := financialSeries{"TWSE:2317", "BASIC_SHARES_OUTSTANDING", "FQ", "shares"}
	honHaiOutstanding := financialSeries{"TWSE_DLY:2317", "TOTAL_SHARES_OUTSTANDING", "FQ", "shares"}
	checkPoint(honHaiBasicShares, "2025-03-17", "2024-12-31T13:00:00+08:00", 13889245922)
	checkPoint(honHaiBasicShares, "2026-03-16", "2025-12-31T13:00:00+08:00", 13962738922)
	checkPoint(honHaiOutstanding, "2024-11-30", "2024-09-30T12:00:00+08:00", 13889245922)
	checkPoint(honHaiOutstanding, "2026-03-16", "2025-12-31T13:00:00+08:00", 13962738922)
	checkPoint(honHaiOutstanding, "2026-08-31", "2026-06-30T12:00:00+08:00", 14025682922)
	checkPoint(honHaiOutstanding, "2026-11-16", "2026-09-30T12:00:00+08:00", 14074262922)
	honHaiAnnual := financialSeries{"TWSE_DLY:2317", "TOTAL_SHARES_OUTSTANDING", "FY", "shares"}
	globalWafersAnnual := financialSeries{"TPEX:6488", "TOTAL_SHARES_OUTSTANDING", "FY", "shares"}
	checkPoint(honHaiAnnual, "2026-03-15", "2024-12-31T13:00:00+08:00", 13889245922)
	checkPoint(honHaiAnnual, "2026-03-16", "2025-12-31T13:00:00+08:00", 13962738922)
	checkPoint(globalWafersAnnual, "2026-03-09", "2024-12-31T13:00:00+08:00", 478114000)
	checkPoint(globalWafersAnnual, "2026-03-10", "2025-12-31T13:00:00+08:00", 478114000)
	checkPoint(honHaiAnnual, "2026-11-27", "2025-12-31T13:00:00+08:00", 13962738922)
	checkPoint(globalWafersAnnual, "2026-11-27", "2025-12-31T13:00:00+08:00", 478114000)
	checkPoint(financialSeries{"TWSE:2317", "EARNINGS_PER_SHARE_BASIC", "TTM", "TWD/share"},
		"2026-11-16", "2026-09-30T12:00:00+08:00", 16.5814)
	checkPoint(financialSeries{"TPEX:6488", "TOTAL_SHARES_OUTSTANDING", "FQ", "shares"},
		"2026-11-06", "2026-09-30T12:00:00+08:00", 528113000.00000006)
	checkPoint(financialSeries{"TPEX:6488", "EARNINGS_PER_SHARE_DILUTED", "FQ", "TWD/share"},
		"2023-03-31", "2022-12-30T13:00:00+08:00", 12.5273)
	check("TWSE:2317", "DILUTED_NET_INCOME", "FQ", "2023-03-31", "2022-12-30T13:00:00+08:00", 40000303000)
	check("TPEX:6488", "DILUTED_NET_INCOME", "FQ", "2023-03-31", "2022-12-30T13:00:00+08:00", 5783937000)
	checkPoint(globalWafersEPS, "2026-11-05", "2026-06-30T12:00:00+08:00", 7.9042)
	checkPoint(globalWafersEPS, "2026-11-06", "2026-09-30T12:00:00+08:00", 3.133)
	checkPoint(financialSeries{"TPEX:6488", "EARNINGS_PER_SHARE_DILUTED", "FQ", "TWD/share"}, "2023-08-02", "2023-06-30T12:00:00+08:00", 10.714)
	checkPoint(financialSeries{"TPEX:6488", "EARNINGS_PER_SHARE_DILUTED", "FQ", "TWD/share"}, "2025-02-26", "2024-12-31T13:00:00+08:00", 0.8477)
	checkPoint(financialSeries{"TPEX:6488", "EARNINGS_PER_SHARE", "TTM", "TWD/share"}, "2026-11-06", "2026-09-30T12:00:00+08:00", 19.5806)
	checkPoint(financialSeries{"TWSE:2317", "DILUTED_SHARES_OUTSTANDING", "FQ", "shares"}, "2026-11-16", "2026-09-30T12:00:00+08:00", 14198610000)
	checkPoint(honHaiDilutedTTM, "2026-11-16", "2026-09-30T12:00:00+08:00", 16.4203)

	f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,'2023-03-15T14:15:06+08:00','2023-03-15T14:15:06+08:00',
		  'https://mopsov.twse.com.tw/mops/web/t05st01','{"period_months":3,"fiscal_year_end_month":12}',revision
		FROM dataset_records WHERE symbol='2317' AND dataset='TaiwanStockFinancialStatements' AND date='2022-12-31'
		AND payload->>'type'='PreTaxIncome'`)
	check("TWSE:2317", "PRETAX_INCOME", "FQ", "2023-03-15", "2023-01-03T09:00:00+08:00", 52450606000)

	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','1')
		WHERE symbol='2317' AND dataset='TaiwanStockFinancialStatements' AND date='2026-06-30'
		AND payload->>'type'='EquityAttributableToOwnersOfParent'`)
	check("TWSE:2317", "NET_INCOME", "TTM", "2026-11-12", "2026-03-31T12:00:00+08:00", 197165247000)
	check("TWSE:2317", "TOTAL_REVENUE", "FQ", "2026-11-12", "2026-09-30T12:00:00+08:00", 3015633915000)
	checkPoint(honHaiDilutedTTM, "2026-11-16", "2026-03-31T12:00:00+08:00", 13.9668)

	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','1')
		WHERE symbol='6488' AND dataset='TaiwanStockFinancialStatements' AND date='2026-09-30'
		AND payload->>'type'='GrossProfit'`)
	check("TPEX:6488", "GROSS_PROFIT", "FQ", "2026-11-06", "2026-06-30T12:00:00+08:00", 3096986000)
	check("TPEX:6488", "COST_OF_GOODS", "FQ", "2026-11-06", "2026-09-30T12:00:00+08:00", -11942944000)

	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','0')
		WHERE symbol='2317' AND dataset='TaiwanStockBalanceSheet' AND date='2024-12-31'
		AND payload->>'type'='NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'`)
	checkPoint(honHaiOutstanding, "2025-03-17", "2024-09-30T12:00:00+08:00", 13889245922)
	checkPoint(honHaiAnnual, "2025-03-17", "2023-12-29T13:00:00+08:00", 13861507922)
	checkPoint(honHaiEPS, "2025-03-17", "2024-09-30T12:00:00+08:00", 3.5532)
}
