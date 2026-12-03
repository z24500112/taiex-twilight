package httpapi

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestPineTSMCFiscalPeriods(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/pine-site-tsmc-fiscal-periods-20261126.json")
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct {
		Cutoff               string
		Records, Prices      json.RawMessage
		ExistingPublications []json.RawMessage `json:"existing_publications"`
		RegisteredOverrides  int               `json:"registered_overrides"`
	}
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Cutoff != "2026-11-24" || len(snapshot.ExistingPublications) != 0 || snapshot.RegisteredOverrides != 0 {
		t.Fatal("unexpected site publication or import configuration")
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('2330','台積電','twse','stock');`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,record_key,payload,revision FROM jsonb_to_recordset($1)
		AS r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint)`, snapshot.Records)
	f.sql(t, `INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT symbol,date,close,volume,market,'site-snapshot',1 FROM jsonb_to_recordset($1)
		AS r(symbol text,date date,close numeric,volume bigint,market text)`, snapshot.Prices)

	readUnit := func(t *testing.T, field, period, end, unit string) []pineEventPoint {
		t.Helper()
		url := "/pine-data/TWSE_DLY:2330?function=financial&field=" + field + "&period=" + period + "&end=" + end
		status, response := otpHTTP(t, f.client, f.srv.URL, "GET", url, nil)
		if status != 200 || response["unit"] != unit {
			t.Fatalf("%s: status %d, response %v", url, status, response)
		}
		encoded, err := json.Marshal(response["items"])
		if err != nil {
			t.Fatal(err)
		}
		var points []pineEventPoint
		if err := json.Unmarshal(encoded, &points); err != nil {
			t.Fatal(err)
		}
		for index, point := range points {
			if point.Value == nil || (index > 0 && point.Time <= points[index-1].Time) {
				t.Fatalf("%s: invalid event %+v", url, point)
			}
		}
		return points
	}
	read := func(field, period, end string) []pineEventPoint { return readUnit(t, field, period, end, "TWD") }
	for _, group := range []struct {
		field   string
		periods []string
	}{
		{"TOTAL_REVENUE", []string{"FY", "TTM", "FH"}},
		{"GROSS_PROFIT", []string{"FY", "TTM", "FH"}},
		{"OPER_INCOME", []string{"FY", "TTM", "FH"}},
		{"PRETAX_INCOME", []string{"FQ", "FY", "TTM", "FH"}},
		{"NET_INCOME", []string{"FY", "TTM", "FH"}},
		{"RETAINED_EARNINGS", []string{"FY", "FH"}},
	} {
		for _, period := range group.periods {
			points := read(group.field, period, snapshot.Cutoff)
			encoded, err := json.Marshal(points)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("PINE_TSMC_PERIOD_API %s %s %s", group.field, period, encoded)
			if period == "FH" && len(points) != 0 {
				t.Errorf("%s returned half-year data from quarterly rows", group.field)
			}
		}
	}
	t.Logf("PINE_TSMC_PERIOD_INPUT %x", sha256.Sum256(raw))
	t.Logf("PINE_TSMC_PERIOD_FILINGS %x", sha256.Sum256([]byte(pineTSMCFilingsJSON)))
	t.Logf("PINE_TSMC_PERIOD_EPS %x", sha256.Sum256([]byte(pineTSMCFinancialEPSJSON)))
	checkLast := func(field, period, end, stamp string, amount float64) {
		t.Helper()
		points := read(field, period, end)
		at, err := time.Parse(time.RFC3339, stamp)
		if err != nil || len(points) == 0 {
			t.Fatalf("%s/%s cutoff %s: %v", field, period, end, points)
		}
		last := points[len(points)-1]
		if last.Time != at.UnixMilli() || *last.Value != amount {
			t.Errorf("%s/%s cutoff %s: got %d %.0f, want %d %.0f", field, period, end, last.Time, *last.Value, at.UnixMilli(), amount)
		}
	}
	checkLast("TOTAL_REVENUE", "FY", "2026-02-25", "2024-12-31T05:00:00Z", 2894307699000)
	checkLast("TOTAL_REVENUE", "FY", "2026-02-26", "2025-12-31T05:00:00Z", 3809054272000)
	checkLast("TOTAL_REVENUE", "TTM", "2026-11-12", "2026-06-30T04:00:00Z", 4440492429000)
	checkLast("TOTAL_REVENUE", "TTM", "2026-11-13", "2026-09-30T04:00:00Z", 4944817395000)
	checkLast("PRETAX_INCOME", "FQ", "2026-11-13", "2026-09-30T04:00:00Z", 909529135000)
	checkLast("PRETAX_INCOME", "TTM", "2026-11-13", "2026-09-30T04:00:00Z", 3047516133000)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','911038770001'),revision=revision+1
		WHERE dataset='TaiwanStockFinancialStatements' AND symbol='2330' AND date='2026-09-30' AND payload->>'type'='PreTaxIncome'`)
	checkLast("PRETAX_INCOME", "FQ", snapshot.Cutoff, "2026-06-30T04:00:00Z", 860991615000)
	checkLast("PRETAX_INCOME", "TTM", snapshot.Cutoff, "2026-06-30T04:00:00Z", 2661931283000)

	// A published six-month statement of a quarterly reporter is not a FH
	// value: TSMC's FH fields are na in TradingView (v6 probes of 2026-12-03).
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES ('TaiwanStockFinancialStatements','2330','2025-06-30','half-year-revenue',
		'{"stock_id":"2330","date":"2025-06-30","type":"Revenue","value":1773045533000}',1);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		VALUES ('TaiwanStockFinancialStatements','2330','2025-06-30','half-year-revenue',
		'2025-08-14T19:00:00+08','2025-08-14T19:00:00+08','https://example.com/disclosed-six-month-test',
		'{"period_months":6,"fiscal_year_end_month":12}',1)`)
	if points := read("TOTAL_REVENUE", "FH", "2025-08-13"); len(points) != 0 {
		t.Fatal("half-year statement was available before its recorded release", points)
	}
	if points := read("TOTAL_REVENUE", "FH", "2025-08-14"); len(points) != 0 {
		t.Fatal("a quarterly reporter's six-month revenue became a FH value", points)
	}

	t.Run("DilutedShareBasis", func(t *testing.T) {
		const field = "DILUTED_SHARES_OUTSTANDING"
		for _, sample := range []struct {
			end, anchor string
			shares      float64
		}{
			{"2026-11-12", "2026-06-30T12:00:00+08:00", 25931771000},
			{"2026-11-13", "2026-09-30T12:00:00+08:00", 25931952000},
			{"2026-11-24", "2026-09-30T12:00:00+08:00", 25931952000},
			{"2026-11-25", "2026-09-30T12:00:00+08:00", 25931693000},
		} {
			points := readUnit(t, field, "FQ", sample.end, "shares")
			at, err := time.Parse(time.RFC3339, sample.anchor)
			if err != nil || len(points) == 0 || *points[len(points)-1].Value != sample.shares || points[len(points)-1].Time != at.UnixMilli() {
				t.Fatalf("cutoff %s: %v, want %.0f shares at %s", sample.end, points, sample.shares, sample.anchor)
			}
		}
		for _, item := range []struct {
			field, period, unit string
			latest              float64
		}{
			{"BASIC_SHARES_OUTSTANDING", "FQ", "shares", 25930729000},
			{field, "FQ", "shares", 25931693000},
			{"EARNINGS_PER_SHARE_DILUTED", "FQ", "TWD/share", 29.4256},
			{field, "FY", "shares", 25930557000},
			{"NET_INCOME", "FQ", "TWD", 763064422000},
		} {
			points := readUnit(t, item.field, item.period, "2026-11-27", item.unit)
			if len(points) == 0 || *points[len(points)-1].Value != item.latest {
				t.Fatalf("%s/%s: %v", item.field, item.period, points)
			}
			encoded, err := json.Marshal(points)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("PINE_TSMC_SHARE_API %s %s %s %s", item.field, item.period, item.unit, encoded)
		}
		t.Logf("PINE_TSMC_SHARE_INPUT %x", sha256.Sum256(raw))
		t.Logf("PINE_TSMC_SHARE_BASIS %x", sha256.Sum256([]byte(pineTSMCDilutedShareBasesJSON)))
		f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','763064422001')
			WHERE symbol='2330' AND date='2026-09-30' AND payload->>'type'='EquityAttributableToOwnersOfParent'`)
		points := readUnit(t, field, "FQ", "2026-11-27", "shares")
		if len(points) == 0 || *points[len(points)-1].Value != 25931771000 {
			t.Fatal("share basis applied without matching the issuer's quarterly net income")
		}
	})
}
