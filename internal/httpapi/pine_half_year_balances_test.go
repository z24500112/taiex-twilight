package httpapi

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

const pineHalfYearSnapshot = "pine-site-taiwan-half-year-balances-20261202"

func TestPineHalfYearBalanceSource(t *testing.T) {
	var original struct {
		Filings []struct {
			Ticker, File, SHA256 string
			FiledAt              string `json:"filed_at"`
			Observations         []struct {
				Period  string `json:"fiscal_end"`
				Amounts map[string]int64
			}
		}
	}
	raw, err := os.ReadFile("../../testdata/pine-twse-taiwan-half-year-filings-20261202.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &original); err != nil {
		t.Fatal(err)
	}
	columns := map[string]string{
		"current_assets": "CurrentAssets", "current_liabilities": "CurrentLiabilities", "inventory": "Inventories",
		"inventory_prepayments": "InventoryPurchasePrepayments", "total_assets": "TotalAssets",
		"equity": "Equity", "minority": "NoncontrollingInterests",
	}
	used := map[[2]string]bool{}
	documents := map[string]bool{}
	for ticker, series := range pineHalfYearFilings {
		var rows []map[string]any
		if err := json.Unmarshal(series, &rows); err != nil {
			t.Fatal(err)
		}
		for _, row := range rows {
			key := [2]string{row["document"].(string), row["period"].(string)}
			if used[key] {
				t.Fatalf("duplicate observation %v", key)
			}
			for _, filing := range original.Filings {
				if filing.Ticker != ticker || filing.File != key[0] || filing.FiledAt != row["filed_at"] || filing.SHA256 != row["sha256"] {
					continue
				}
				for _, obs := range filing.Observations {
					if obs.Period != key[1] {
						continue
					}
					for dest, line := range columns {
						amount, exists := obs.Amounts[line]
						if (!exists && dest != "inventory_prepayments") || row[dest] != float64(amount) {
							t.Fatalf("%s %v %s: got %v, filed %d", ticker, key, line, row[dest], amount)
						}
					}
					used[key] = true
					documents[key[0]] = true
				}
			}
			if !used[key] {
				t.Fatalf("no matching filed observation for %s %v", ticker, key)
			}
		}
	}
	if len(used) != 9 || len(documents) != 8 {
		t.Fatalf("%d observations in %d filings", len(used), len(documents))
	}
}

func TestPineHalfYearBalanceTaxNotes(t *testing.T) {
	var notes struct {
		Ticker  string
		Filings []struct {
			File, SHA256 string
			Period       string           `json:"fiscal_end"`
			FiledAt      string           `json:"filed_at"`
			Total        int64            `json:"total_assets_as_filed"`
			Gross        int64            `json:"liability_gross"`
			Net          int64            `json:"liability_net"`
			AssetLines   map[string]int64 `json:"asset_lines"`
		}
	}
	raw, err := os.ReadFile("../../testdata/pine-twse-honhai-half-year-tax-notes-20261203.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &notes); err != nil {
		t.Fatal(err)
	}
	checked := make(map[[2]string]bool)
	for ticker, source := range pineHalfYearFilings {
		var periods []struct {
			Document, Period, SHA256 string
			FiledAt                  string `json:"filed_at"`
			Total                    int64  `json:"total_assets"`
			Gross                    *int64 `json:"noncurrent_tax_liability_gross"`
			Net                      *int64 `json:"noncurrent_tax_liability_net"`
		}
		if err := json.Unmarshal(source, &periods); err != nil {
			t.Fatal(err)
		}
		for _, p := range periods {
			if p.Gross == nil && p.Net == nil {
				continue
			}
			key := [2]string{p.Document, p.Period}
			for _, n := range notes.Filings {
				if ticker != notes.Ticker || p.Document != n.File || p.Period != n.Period {
					continue
				}
				var assets int64
				for _, value := range n.AssetLines {
					assets += value
				}
				if checked[key] || p.Gross == nil || p.Net == nil || *p.Gross != n.Gross || *p.Net != n.Net ||
					n.Gross-n.Net != assets || assets <= 0 || p.Total != n.Total || p.SHA256 != n.SHA256 || p.FiledAt != n.FiledAt {
					t.Fatalf("inconsistent noncurrent income tax amounts or filing for %v", key)
				}
				checked[key] = true
			}
			if !checked[key] {
				t.Fatalf("no published noncurrent tax note for %v", key)
			}
		}
	}
	if len(checked) != 3 || len(checked) != len(notes.Filings) {
		t.Fatalf("matched %d of %d filed tax reconciliations", len(checked), len(notes.Filings))
	}
}

func filedHalfYearFixture(t *testing.T) (*recoveryFixture, string) {
	t.Helper()
	f := recoverySetup(t)
	var snapshot map[string]json.RawMessage
	digest := decodePineMinuteSnapshot(t, pineHalfYearSnapshot+"-inputs.json.gz", &snapshot)
	if string(snapshot["registered_overrides"]) != "0" || string(snapshot["through"]) != `"2026-12-02"` {
		t.Fatal("unexpected FH dataset or analysis date")
	}
	for _, table := range [][2]string{
		{"instruments", "instruments"}, {"market_periods", "market_periods"}, {"prices", "prices"},
		{"dataset_records", "records"}, {"research_publications", "publications"}, {"instrument_events", "events"},
		{"calendar", "calendar"}, {"market_calendar", "sessions"}, {"market_holidays", "holidays"},
	} {
		records, ok := snapshot[table[1]]
		if !ok {
			t.Fatalf("missing input %s", table[1])
		}
		f.sql(t, "INSERT INTO "+table[0]+" SELECT * FROM jsonb_populate_recordset(NULL::"+table[0]+",$1)", records)
	}
	f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows)
		SELECT symbol,dataset,start_date,end_date,source,status,rows FROM jsonb_populate_recordset(NULL::coverage,$1)`, snapshot["coverage"])
	return f, digest
}

func TestPineHalfYearBalanceMarkets(t *testing.T) {
	f, digest := filedHalfYearFixture(t)
	const through = "2026-12-02"
	responses := map[string]any{}
	get := func(path string) map[string]any {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != 200 {
			t.Fatalf("%s: %d %+v", path, status, body)
		}
		responses[path] = body
		return body
	}
	prices := get("/prices/2330?history=all&end=" + through + "&volume_basis=twse_non_block")
	first, err := time.Parse(time.DateOnly, prices["available_from"].(string))
	if err != nil {
		t.Fatal(err)
	}
	get("/pine-calendar?history=all&from=" + first.AddDate(0, 0, -7).Format(time.DateOnly) + "&to=2026-12-06")
	get("/pine-calendar?history=all&from=" + first.AddDate(0, 0, -31).Format(time.DateOnly) + "&to=2026-12-31")
	raw, err := json.Marshal(map[string]any{"through": through, "input_sha256": digest, "responses": responses})
	if err != nil {
		t.Fatal(err)
	}
	if path := os.Getenv("PINE_HALF_YEAR_MARKET_CAPTURE"); path != "" {
		if err := os.WriteFile(path, raw, 0600); err != nil {
			t.Fatal(err)
		}
		return
	}
	var expected json.RawMessage
	decodePineMinuteSnapshot(t, pineHalfYearSnapshot+"-markets.json.gz", &expected)
	if !bytes.Equal(raw, expected) {
		t.Fatal("full FH stock market response differs from the capture")
	}
}

func historicalHalfYearExpectations(t *testing.T) map[[4]string]pineBalanceQuery {
	t.Helper()
	file, err := os.Open("../../testdata/pine-site-taiwan-half-year-balances-20261202-ratios.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var snapshots []pineBalanceQuery
	if err := json.NewDecoder(reader).Decode(&snapshots); err != nil {
		t.Fatal(err)
	}
	selected := make(map[[4]string]pineBalanceQuery)
	for _, q := range snapshots {
		if q.Period == "FH" && (q.Ticker == "TWSE:2317" || q.Ticker == "TPEX:6488") {
			selected[[4]string{q.Ticker, q.Field, q.Period, q.End}] = q
		}
	}
	if len(selected) != 18 {
		t.Fatalf("expected 18 independently captured historical requests, found %d", len(selected))
	}
	var accounts []pineBalanceQuery
	decodePineMinuteSnapshot(t, pineFHAccountSnapshot+"-api.json.gz", &accounts)
	for _, q := range accounts {
		key := [4]string{q.Ticker, q.Field, q.Period, q.End}
		if previous, ok := selected[key]; ok && !reflect.DeepEqual(previous, q) {
			t.Fatalf("incompatible financial captures for %v", key)
		}
		selected[key] = q
	}
	return selected
}

// Replay the two issuers from the native FH study through the authenticated
// endpoint. Keep a separate capture of the same requests before the data change.
func TestPineHalfYearBalanceHistory(t *testing.T) {
	f, _ := filedHalfYearFixture(t)
	fields := []string{"TOTAL_CURRENT_ASSETS", "TOTAL_CURRENT_LIABILITIES", "TOTAL_INVENTORY", "TOTAL_ASSETS",
		"TOTAL_EQUITY", "MINORITY_INTEREST", "CURRENT_RATIO", "QUICK_RATIO", "EQUITY_TO_ASSET"}
	var queries []pineBalanceQuery
	for _, ticker := range []string{"TWSE:2317", "TPEX:6488"} {
		for _, field := range fields {
			queries = append(queries, f.pineBalanceQuery(t, ticker, field, "FH", "2026-12-02"))
		}
	}
	if path := os.Getenv("PINE_HALF_YEAR_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, queries)
		return
	}
	assertBalanceQuerySnapshot(t, "pine-site-taiwan-half-year-balances-20261202-api.json.gz", queries)
}

func TestPineHalfYearBalancePublicationDates(t *testing.T) {
	f, _ := pineBalanceSheetSnapshot(t)
	values := func(ticker, field, end string) []any {
		t.Helper()
		q := f.pineBalanceQuery(t, ticker, field, "FH", end)
		if q.Status != 200 {
			t.Fatalf("%s through %s: %+v", ticker, end, q)
		}
		var result []any
		for _, item := range q.Body["items"].([]any) {
			result = append(result, item.(map[string]any)["value"])
		}
		return result
	}
	type release struct {
		day                    string
		current, total, equity float64
	}
	for ticker, releases := range map[string][]release{
		"TWSE_DLY:2317": {{"2005-09-12", 231776711000, 324440346000, 150770867000}, {"2006-04-28", 346164706000, 458982917000, 196089781000},
			{"2006-09-13", 342534465000, 466526901000, 208928375000}, {"2007-04-28", 445069143000, 627106913000, 285416374000},
			{"2007-09-11", 489873860000, 727323447000, 332779650000}, {"2008-04-22", 579890531000, 868370856000, 382309492000}},
		"TPEX:6488": {{"2014-10-08", 8893149000, 21102942000, 12529848000}, {"2015-04-24", 10083409000, 21384763000, 13200814000}},
	} {
		var current, total, equity []any
		check := func(end string) {
			t.Helper()
			for field, want := range map[string][]any{"TOTAL_CURRENT_ASSETS": current, "TOTAL_ASSETS": total, "TOTAL_EQUITY": equity} {
				if got := values(ticker, field, end); !reflect.DeepEqual(got, want) {
					t.Fatalf("%s %s through %s: %v, want %v", ticker, field, end, got, want)
				}
			}
		}
		for _, r := range releases {
			day, err := time.Parse(time.DateOnly, r.day)
			if err != nil {
				t.Fatal(err)
			}
			check(day.AddDate(0, 0, -1).Format(time.DateOnly))
			if r.day == "2007-09-11" {
				// This filing restated the June 2006 balance. The FY 2006
				// comparative does not replace the observed December 2005 vintage.
				current[2] = float64(356307698000)
				total[2] = float64(491101107000)
				equity[2] = float64(220271163000)
			}
			current = append(current, r.current)
			total = append(total, r.total)
			equity = append(equity, r.equity)
			check(r.day)
		}
	}
	// Some installations' trading histories start at the exchange listing.
	// Public filings remain addressable by this issuer on another stock chart.
	f.sql(t, `UPDATE market_periods SET from_date='2015-09-25' WHERE symbol='6488'`)
	if got := values("TPEX:6488", "TOTAL_CURRENT_ASSETS", "2014-10-08"); !reflect.DeepEqual(got, []any{float64(8893149000)}) {
		t.Fatal("lost public prelisting balance", got)
	}
}

func TestPineHalfYearBalanceMerge(t *testing.T) {
	f, _ := pineBalanceSheetSnapshot(t)
	publish := func(period string, amount int64) {
		t.Helper()
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			VALUES('TaiwanStockBalanceSheet','6488',$1,'current-assets',jsonb_build_object('type','CurrentAssets','value',$2::bigint),1)`, period, amount)
		f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
			VALUES('TaiwanStockBalanceSheet','6488',$1,'current-assets','2026-11-01','2026-11-01','https://example.com/filing',
			'{"period_months":6,"fiscal_year_end_month":12}',1)`, period)
	}
	items := func(ticker string) []any {
		t.Helper()
		q := f.pineBalanceQuery(t, ticker, "TOTAL_CURRENT_ASSETS", "FH", "2026-12-02")
		if q.Status != 200 {
			t.Fatal(q)
		}
		return q.Body["items"].([]any)
	}
	prior := items("TPEX:6488")
	publish("2014-12-31", 10083409001)
	publish("2026-06-30", 321)
	f.sql(t, `INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		VALUES('6488','2026-07-01',500,100,'tpex','qa',1) ON CONFLICT DO NOTHING`)
	merged := items("TPEX:6488")
	// The 2026 six-month filing is not a FH value: 6488 also reported the first
	// quarter of 2026, and its native FH series keeps the 2014 half year.
	if len(prior) != 2 || len(merged) != 2 || !reflect.DeepEqual(merged[0], prior[0]) ||
		merged[1].(map[string]any)["time"] != prior[1].(map[string]any)["time"] ||
		merged[1].(map[string]any)["value"] != float64(10083409001) {
		t.Fatalf("unmerged fiscal periods: prior %v, merged %v", prior, merged)
	}
	// A registered, deliberately empty dataset has precedence over both sources.
	f.sql(t, `INSERT INTO pine_data_series(function_name,symbol,field,period,unit,source)
		VALUES('financial','TWSE:2317','TOTAL_CURRENT_ASSETS','FH','TWD','QA registered source')`)
	if got := items("TWSE_DLY:2317"); len(got) != 0 {
		t.Fatal("registered alias did not take precedence", got)
	}
}
