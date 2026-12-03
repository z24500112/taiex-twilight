package httpapi

import (
	"os"
	"reflect"
	"testing"
)

// Recreate the ordinary authenticated endpoint from the independent site
// snapshot. The chart harness consumes these responses including their units
// and fiscal timestamps, and compares them to the original Pine exports.
func TestPineTaiwanRevenueCosts(t *testing.T) {
	f := recoverySetup(t)
	end := seedPineStatementSnapshot(t, f, "", "pine-site-taiwan-revenue-costs-20261128-inputs.json.gz")
	query := func(ticker, field, period, cutoff string) pineBalanceQuery {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
			"?function=financial&field="+field+"&period="+period+"&end="+cutoff, nil)
		return pineBalanceQuery{ticker, field, period, cutoff, status, body}
	}
	var rows []pineBalanceQuery
	fields := []string{"TOTAL_REVENUE", "COST_OF_GOODS", "GROSS_PROFIT", "GROSS_MARGIN", "OPER_INCOME", "NET_INCOME", "OPERATING_MARGIN", "NET_MARGIN"}
	for _, ticker := range []string{"TWSE:2317", "TWSE:2330", "TPEX:6488", "TWSE:0050"} {
		for _, period := range []string{"FQ", "FH", "FY", "TTM"} {
			for _, field := range fields {
				rows = append(rows, query(ticker, field, period, end))
			}
		}
	}
	for _, cutoff := range []string{"2026-11-12", "2026-11-13"} {
		for _, field := range fields[:4] {
			rows = append(rows, query("TWSE_DLY:2330", field, "FQ", cutoff))
		}
	}
	if dest := os.Getenv("PINE_REVENUE_COST_CAPTURE"); dest != "" {
		writeBalanceQueries(t, dest, rows)
		return
	}
	assertBalanceQuerySnapshot(t, "pine-site-taiwan-revenue-costs-20261128-after.json.gz", rows)

	costs := func(ticker, period, cutoff string) []any {
		t.Helper()
		q := query(ticker, "COST_OF_GOODS", period, cutoff)
		if q.Status != 200 || q.Body["unit"] != "TWD" {
			t.Fatalf("unexpected cost response for %s/%s: %+v", ticker, period, q)
		}
		return q.Body["items"].([]any)
	}
	fq := costs("TWSE:2330", "FQ", end)
	before := costs("TWSE_DLY:2330", "FQ", "2026-11-12")
	if len(fq) != 11 || !reflect.DeepEqual(before, fq[:10]) ||
		!reflect.DeepEqual(costs("TWSE_DLY:2330", "FQ", "2026-11-13"), fq) ||
		fq[0].(map[string]any)["value"] != float64(-286870780000) ||
		fq[10].(map[string]any)["value"] != float64(-516896605000) {
		t.Fatalf("quarterly cost disagrees with the published statement or its availability: %v", fq)
	}
	for period, want := range map[string]float64{"FY": -1572481146000, "TTM": -1741089907000} {
		points := costs("TWSE:2330", period, end)
		if len(points) == 0 || points[len(points)-1].(map[string]any)["value"] != want {
			t.Fatalf("%s cost: %v", period, points)
		}
	}
	if len(costs("TWSE:0050", "FQ", end)) != 0 || len(costs("TWSE:2330", "FH", end)) != 0 {
		t.Fatal("ETF cost or undisclosed half-year must remain missing")
	}
	// The 2024 filing corroborates cost through revenue less gross profit.
	// The 2026 filing states cost directly. Neither can verify a new amount.
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}',to_jsonb((payload->>'value')::bigint+1)), revision=revision+1
		WHERE symbol='2330' AND date IN ('2024-03-31','2026-09-30') AND payload->>'type'='CostOfGoodsSold'`)
	if revised := costs("TWSE:2330", "FQ", end); !reflect.DeepEqual(revised, fq[1:10]) {
		t.Fatalf("a revised cost reused release evidence for a different amount: %v", revised)
	}
}
