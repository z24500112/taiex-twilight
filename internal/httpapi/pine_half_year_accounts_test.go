package httpapi

import (
	"encoding/csv"
	"encoding/json"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const pineFHAccountSnapshot = "pine-site-taiwan-honhai-equity-accounts-20261203"

func TestPineHalfYearEquityAccounts(t *testing.T) {
	var spec struct {
		Ticker, Period, Through string
		Fields                  []string
		Exports                 struct{ File string }
		Captures                []struct {
			Timeframe string
			Digest    string `json:"csv_sha256"`
		}
	}
	raw, err := os.ReadFile("../../testdata/pine-tv-taiwan-honhai-equity-accounts-20261203.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	var logs map[string]string
	decodePineMinuteSnapshot(t, spec.Exports.File, &logs)
	rows, err := csv.NewReader(strings.NewReader(logs[spec.Captures[0].Digest])).ReadAll()
	if err != nil || len(rows) != 7 || len(spec.Fields) != 19 || spec.Captures[0].Timeframe != "1D" {
		t.Fatal("invalid native financial updates", err)
	}
	site, _ := filedHalfYearFixture(t)
	earlier, cutoff := pineBalanceSheetSnapshot(t)
	var responses []pineBalanceQuery
	for i, field := range spec.Fields {
		q := site.pineBalanceQuery(t, spec.Ticker, field, spec.Period, spec.Through)
		previous := earlier.pineBalanceQuery(t, spec.Ticker, field, spec.Period, cutoff)
		if q.Status != 200 || previous.Status != 200 || !reflect.DeepEqual(previous.Body, q.Body) {
			t.Fatalf("%s: %d %+v, earlier cutoff %d %+v", field, q.Status, q.Body, previous.Status, previous.Body)
		}
		responses = append(responses, q, previous)
		items := q.Body["items"].([]any)
		index := 0
		last := ""
		for _, raw := range rows[1:] {
			row := strings.Split(raw[1], "|")
			carried, updated := row[12+2*i], row[13+2*i]
			if updated == "NaN" {
				if carried != last {
					t.Fatalf("%s carried %s, want %s", field, carried, last)
				}
				continue
			}
			if index >= len(items) || carried != updated {
				t.Fatalf("missing %s update at %s", field, raw[0])
			}
			item := items[index].(map[string]any)
			date := time.UnixMilli(int64(item["time"].(float64))).UTC().Format(time.DateOnly)
			value := item["value"].(float64)
			// The native study prints 16 decimal places with optional trailing zeros.
			got, _ := strconv.ParseFloat(strconv.FormatFloat(value, 'f', 16, 64), 64)
			want, err := strconv.ParseFloat(updated, 64)
			if err != nil || got != want || !strings.HasPrefix(raw[0], date+"T") {
				t.Fatalf("%s on %s: %.17g, native %s on %s", field, date, value, updated, raw[0])
			}
			index++
			last = updated
		}
		if index != len(items) {
			t.Fatalf("%s: %d site points, %d native", field, len(items), index)
		}
	}
	if path := os.Getenv("PINE_FH_ACCOUNTS_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, responses)
	} else {
		assertBalanceQuerySnapshot(t, pineFHAccountSnapshot+"-api.json.gz", responses)
	}
	for _, sample := range []struct {
		date string
		rows int
		last float64
	}{
		{"2005-09-11", 0, 0}, {"2005-09-12", 1, 18909990000},
		{"2006-09-12", 2, 12128749000}, {"2006-09-13", 3, 11574450000},
		{"2008-04-21", 5, 28628228000}, {"2008-04-22", 6, 29987562000},
	} {
		q := site.pineBalanceQuery(t, "TWSE_DLY:2317", "LONG_TERM_DEBT", "FH", sample.date)
		items, ok := q.Body["items"].([]any)
		if q.Status != 200 || !ok || len(items) != sample.rows || sample.rows > 0 && items[sample.rows-1].(map[string]any)["value"] != sample.last {
			t.Fatalf("debt through %s: %+v", sample.date, q)
		}
	}
	// The extra historical accounts apply to one issuer and fiscal period.
	for _, key := range [][2]string{{"TWSE:2330", "FH"}, {"TWSE:2317", "FY"}} {
		q := site.pineBalanceQuery(t, key[0], "LONG_TERM_DEBT_EXCL_CAPITAL_LEASE", key[1], spec.Through)
		if q.Status != 422 {
			t.Fatalf("unexpected historical source for %s/%s: %+v", key[0], key[1], q)
		}
	}
	site.sql(t, `INSERT INTO pine_data_series(function_name,symbol,field,period,unit,source)
		VALUES('financial','TWSE:2317','LONG_TERM_DEBT_EXCL_CAPITAL_LEASE','FH','TWD','registered source')`)
	q := site.pineBalanceQuery(t, "TWSE_DLY:2317", "LONG_TERM_DEBT_EXCL_CAPITAL_LEASE", "FH", spec.Through)
	if q.Status != 200 || len(q.Body["items"].([]any)) != 0 {
		t.Fatalf("registered FH account did not take precedence: %+v", q)
	}
}
