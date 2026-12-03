package httpapi

import (
	"encoding/json"
	"maps"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Keep each earlier API receipt intact and check its entire tail. The five
// authenticated responses in this review add just the verified 2021 prefix.
func reviewedQuarterlyEquity(t *testing.T) map[[4]string]pineBalanceQuery {
	t.Helper()
	var rows []pineBalanceQuery
	decodePineMinuteSnapshot(t, "pine-site-taiwan-quarterly-source-20261203-equity.json.gz", &rows)
	review := map[[4]string]pineBalanceQuery{}
	for _, q := range rows {
		if (q.Ticker != "TWSE:2317" && q.Ticker != "TPEX:6488") || q.Field != "TOTAL_EQUITY" || (q.Period != "FQ" && q.Period != "FY") {
			t.Fatalf("unexpected equity review %s/%s/%s", q.Ticker, q.Field, q.Period)
		}
		review[[4]string{q.Ticker, q.Field, q.Period, q.End}] = q
	}
	if len(rows) != 5 || len(review) != len(rows) {
		t.Fatal("incomplete quarterly equity review")
	}
	return review
}

func withReviewedQuarterlyEquity(t *testing.T, prior pineBalanceQuery, review map[[4]string]pineBalanceQuery) pineBalanceQuery {
	t.Helper()
	ticker := strings.Replace(prior.Ticker, "TWSE_DLY:", "TWSE:", 1)
	current, ok := review[[4]string{ticker, prior.Field, prior.Period, prior.End}]
	if !ok {
		return prior
	}
	rows := current.Body["items"].([]any)
	count := 2
	if prior.Period == "FY" {
		count = 1
	}
	tail := maps.Clone(current.Body)
	tail["items"] = rows[count:]
	if current.Status != prior.Status || !reflect.DeepEqual(prior.Body, tail) {
		t.Fatalf("the older equity response differs beyond the 2021 observations for %s/%s", ticker, prior.Period)
	}
	prior.Body = current.Body
	return prior
}

func seedQuarterlyIncome(t *testing.T, f *recoveryFixture) {
	t.Helper()
	var income struct {
		Records json.RawMessage
	}
	decodePineMinuteSnapshot(t, "pine-site-taiwan-revenue-costs-20261128-inputs.json.gz", &income)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,symbol,date,record_key,payload,revision FROM jsonb_to_recordset($1)
		r(dataset text,symbol text,date date,record_key text,payload jsonb,revision bigint)
		WHERE dataset='TaiwanStockFinancialStatements' AND symbol IN ('2317','6488')`, income.Records)
}

// Replay the financial requests against the stock-page handler using
// independently captured balance and income rows.
func TestPineQuarterlySourceHistory(t *testing.T) {
	f, _ := filedHalfYearFixture(t)
	seedQuarterlyIncome(t, f)
	fields := []string{
		"TOTAL_EQUITY", "INCOME_TAX_PAYABLE", "CASH_N_EQUIVALENTS", "CASH_N_SHORT_TERM_INVEST",
		"TOTAL_NON_CURRENT_ASSETS", "PPE_TOTAL_NET", "DEFERRED_TAX_ASSESTS", "TOTAL_LIABILITIES_SHRHLDRS_EQUITY",
		"CURRENT_RATIO", "BOOK_VALUE_PER_SHARE", "TOTAL_SHARES_OUTSTANDING", "BASIC_SHARES_OUTSTANDING",
		"DILUTED_SHARES_OUTSTANDING", "EARNINGS_PER_SHARE_BASIC", "EARNINGS_PER_SHARE_DILUTED",
		"TOTAL_REVENUE", "GROSS_PROFIT", "NET_INCOME", "OPER_INCOME",
	}
	var responses []pineBalanceQuery
	for _, ticker := range []string{"TWSE:2317", "TPEX:6488"} {
		for _, field := range fields {
			responses = append(responses, f.pineBalanceQuery(t, ticker, field, "FQ", "2026-12-02"))
		}
	}
	// A period-end observation first becomes available on the filing date.
	// The two companies did not file their September or December accounts together.
	for _, item := range []struct {
		ticker, prior, filed, barDate string
		value                         float64
		count                         int
	}{
		{"TWSE:2317", "2021-11-14", "2021-11-15", "2021-09-30", 1513154679000, 1},
		{"TWSE:2317", "2022-03-27", "2022-03-28", "2021-12-30", 1573260118000, 2},
		{"TPEX:6488", "2021-11-02", "2021-11-03", "2021-09-30", 47411348000, 1},
		{"TPEX:6488", "2022-03-15", "2022-03-16", "2021-12-30", 45631503000, 2},
	} {
		before := f.pineBalanceQuery(t, item.ticker, "TOTAL_EQUITY", "FQ", item.prior)
		after := f.pineBalanceQuery(t, item.ticker, "TOTAL_EQUITY", "FQ", item.filed)
		values := after.Body["items"].([]any)
		if len(before.Body["items"].([]any)) != item.count-1 || len(values) != item.count {
			t.Fatalf("%s: unexpected number of equity observations across %s", item.ticker, item.filed)
		}
		point := values[len(values)-1].(map[string]any)
		stamp := time.UnixMilli(int64(point["time"].(float64))).UTC().Format(time.DateOnly)
		if point["value"] != item.value || stamp != item.barDate {
			t.Fatalf("%s: equity on %s: %+v", item.ticker, item.filed, point)
		}
	}
	if output := os.Getenv("PINE_QUARTERLY_HISTORY_CAPTURE"); output != "" {
		writeBalanceQueries(t, output, responses)
	} else {
		assertBalanceQuerySnapshot(t, "pine-site-taiwan-quarterly-source-20261203-api.json.gz", responses)
	}
}
