package httpapi

import (
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const pineFHCalendarSnapshot = "pine-site-taiwan-fh-source-calendar-20261203"

func TestPineHalfYearExchangeSessions(t *testing.T) {
	var spec struct {
		Archive struct{ File string }
		Months  []struct {
			Month, SHA256, Last string
			Rows                int
		}
	}
	raw, err := os.ReadFile("../../testdata/pine-twse-taiwan-fh-sessions-20261203.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	var reports, sessions map[string]string
	decodePineMinuteSnapshot(t, spec.Archive.File, &reports)
	if err := json.Unmarshal([]byte(pineHalfYearSourceSessions), &sessions); err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, m := range spec.Months {
		source := reports[m.SHA256]
		if fmt.Sprintf("%x", sha256.Sum256([]byte(source))) != m.SHA256 {
			t.Fatalf("exchange report %s changed", m.Month)
		}
		var report struct {
			Stat, Date string
			Data       [][]string
		}
		if err := json.Unmarshal([]byte(source), &report); err != nil {
			t.Fatal(err)
		}
		if report.Stat != "OK" || report.Date != m.Month+"01" || len(report.Data) != m.Rows || m.Rows == 0 {
			t.Fatal("exchange report", m.Month)
		}
		var year, month, day int
		if _, err := fmt.Sscanf(strings.TrimSpace(report.Data[m.Rows-1][0]), "%d/%d/%d", &year, &month, &day); err != nil {
			t.Fatal(err)
		}
		session := time.Date(year+1911, time.Month(month), day, 0, 0, 0, 0, time.UTC)
		if session.Format("200601") != m.Month || session.Format(time.DateOnly) != m.Last {
			t.Fatal("exchange session", m.Month)
		}
		fiscalEnd := time.Date(session.Year(), session.Month()+1, 0, 0, 0, 0, 0, time.UTC)
		if date, ok := sessions[fiscalEnd.Format(time.DateOnly)]; ok {
			if date != m.Last {
				t.Errorf("period %s: site %s, TWSE %s", fiscalEnd, date, m.Last)
			}
			checked++
		}
	}
	if checked != 8 || checked != len(sessions) {
		t.Fatalf("%d of %d fiscal-end sessions checked", checked, len(sessions))
	}
}

type pineFHObservation struct {
	open, close int64
	value       float64
}

func readPineFHSourceDates(t *testing.T, text string, fields map[string][]string, chart, frame string) map[[2]string][]pineFHObservation {
	t.Helper()
	rows, err := csv.NewReader(strings.NewReader(text)).ReadAll()
	if err != nil || len(rows) != 9 {
		t.Fatal("invalid financial source log", err)
	}
	points := map[[2]string][]pineFHObservation{}
	for _, row := range rows[1:] {
		cols := strings.Split(row[1], "|")
		if len(cols) < 12 || cols[0] != "HFS" || cols[2] != chart || cols[3] != frame || len(cols[12:]) != len(fields[cols[1]]) {
			t.Fatal("unexpected source log row", row[0])
		}
		for i, cell := range cols[12:] {
			raw := strings.Split(cell, ",")
			if len(raw) != 4 || raw[0] != fields[cols[1]][i] {
				t.Fatal("unexpected source log field", cell)
			}
			open, e1 := strconv.ParseInt(raw[1], 10, 64)
			close, e2 := strconv.ParseInt(raw[2], 10, 64)
			value, e3 := strconv.ParseFloat(raw[3], 64)
			if e1 != nil || e2 != nil || e3 != nil || close <= open {
				t.Fatal("invalid financial source observation", cell)
			}
			key := [2]string{cols[1], raw[0]}
			list := points[key]
			point := pineFHObservation{open, close, value}
			if len(list) > 0 {
				last := list[len(list)-1]
				if last == point {
					continue
				} // The field carried an earlier source bar.
				if open <= last.open {
					t.Fatal("non-chronological source bars", key, point)
				}
			}
			points[key] = append(list, point)
		}
	}
	return points
}

func (f *recoveryFixture) pineFHSourceQuery(t *testing.T, ticker, field, end string) pineBalanceQuery {
	t.Helper()
	status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
		"?function=financial&field="+field+"&period=FH&source_bars=1&end="+end, nil)
	return pineBalanceQuery{ticker, field, "FH", end, status, body}
}

func TestPineHalfYearSourceCalendar(t *testing.T) {
	var spec struct {
		Through  string
		Fields   map[string][]string
		Exports  struct{ File string }
		Captures []struct {
			Tag, Chart, Timeframe string
			Digest                string `json:"csv_sha256"`
		}
	}
	raw, err := os.ReadFile("../../testdata/pine-tv-taiwan-fh-source-calendar-20261203.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	var logs map[string]string
	decodePineMinuteSnapshot(t, spec.Exports.File, &logs)
	var native map[[2]string][]pineFHObservation
	captures := 0
	for _, c := range spec.Captures {
		if c.Tag != "HFS" {
			continue
		}
		text := logs[c.Digest]
		if fmt.Sprintf("%x", sha256.Sum256([]byte(text))) != c.Digest {
			t.Fatal("native CSV digest", c.Chart, c.Timeframe)
		}
		points := readPineFHSourceDates(t, text, spec.Fields, c.Chart, c.Timeframe)
		if native != nil && !reflect.DeepEqual(points, native) {
			t.Fatal("financial source varied by chart", c.Chart, c.Timeframe)
		}
		native = points
		captures++
	}
	if captures != 5 || len(native) != 33 {
		t.Fatal("incomplete native source observations", captures, len(native))
	}
	site, _ := filedHalfYearFixture(t)
	previous, cutoff := pineBalanceSheetSnapshot(t)
	var responses, legacy []pineBalanceQuery
	for _, issuer := range []string{"TWSE:2317", "TPEX:6488"} {
		for _, field := range spec.Fields[issuer] {
			current := site.pineFHSourceQuery(t, issuer, field, spec.Through)
			prior := previous.pineFHSourceQuery(t, issuer, field, cutoff)
			if current.Status != 200 || prior.Status != 200 || !reflect.DeepEqual(current.Body, prior.Body) {
				t.Fatalf("%s %s: current %+v, previous %+v", issuer, field, current, prior)
			}
			responses = append(responses, current, prior)
			legacy = append(legacy, site.pineBalanceQuery(t, issuer, field, "FH", spec.Through),
				previous.pineBalanceQuery(t, issuer, field, "FH", cutoff))
			expected := native[[2]string{issuer, field}]
			items := current.Body["items"].([]any)
			if len(items) != len(expected) {
				t.Fatalf("%s %s: site %d, native %d", issuer, field, len(items), len(expected))
			}
			for i, raw := range items {
				item := raw.(map[string]any)
				point := expected[i]
				value, _ := strconv.ParseFloat(strconv.FormatFloat(item["value"].(float64), 'f', 16, 64), 64)
				if item["time"] != float64(point.open) || item["openTime"] != float64(point.open) || item["closeTime"] != float64(point.close) || value != point.value {
					t.Fatalf("%s %s at %d: site %v, native %+v", issuer, field, i, item, point)
				}
			}
		}
	}
	if path := os.Getenv("PINE_FH_SOURCE_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, responses)
	} else {
		assertBalanceQuerySnapshot(t, pineFHCalendarSnapshot+"-api.json.gz", responses)
	}
	if path := os.Getenv("PINE_FH_DEFAULT_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, legacy)
	} else {
		assertBalanceQuerySnapshot(t, pineFHCalendarSnapshot+"-default.json.gz", legacy)
	}
	for _, example := range []struct {
		end   string
		count int
	}{{"2006-04-27", 1}, {"2006-04-28", 2}} {
		result := site.pineFHSourceQuery(t, "TWSE_DLY:2317", "TOTAL_EQUITY", example.end)
		if result.Status != 200 || len(result.Body["items"].([]any)) != example.count {
			t.Fatalf("as of %s: %+v", example.end, result)
		}
	}
	site.sql(t, `INSERT INTO pine_data_series(function_name,symbol,field,period,unit,source)
		VALUES('financial','TWSE:2317','TOTAL_EQUITY','FH','TWD','registered source')`)
	override := site.pineFHSourceQuery(t, "TWSE_DLY:2317", "TOTAL_EQUITY", spec.Through)
	if override.Status != 200 || len(override.Body["items"].([]any)) != 0 {
		t.Fatal("registered dataset precedence", override)
	}
}
