package marketdata

import (
	"context"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
	"twstock/internal/provider"
)

func testCalendar() Calendar {
	c := Calendar{}
	for d := Day("2026-01-01"); d.Before(Day("2027-02-01")); d = d.AddDate(0, 0, 1) {
		c[d.Format("2006-01-02")] = d.Weekday() != time.Saturday && d.Weekday() != time.Sunday
	}
	for _, s := range []string{"2026-02-12", "2026-02-13", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-10-23", "2026-10-26", "2027-01-01"} {
		c[s] = false
	}
	return c
}
func TestSessionsAndExpiry(t *testing.T) {
	c := testCalendar()
	cases := []struct {
		at, date, session string
		ok                bool
	}{{"2026-11-13 15:00:00", "2026-11-16", "night", true}, {"2026-11-14 04:59:00", "2026-11-16", "night", true}, {"2026-11-14 15:00:00", "", "", false}, {"2026-11-15 01:00:00", "", "", false}, {"2026-11-13 08:45:00", "2026-11-13", "day", true}, {"2026-11-13 14:00:00", "", "", false}, {"2026-02-11 15:00:00", "2026-02-23", "night", true}, {"2026-02-12 04:59:00", "2026-02-23", "night", true}, {"2026-10-22 15:00:00", "2026-10-27", "night", true}, {"2026-10-23 04:59:00", "2026-10-27", "night", true}, {"2026-10-23 08:45:00", "", "", false}, {"2026-10-23 15:00:00", "", "", false}, {"2026-12-31 23:59:00", "2027-01-04", "night", true}, {"2027-01-01 04:59:00", "2027-01-04", "night", true}}
	for _, tc := range cases {
		ts, _ := time.ParseInLocation("2006-01-02 15:04:05", tc.at, Taipei)
		d, s, _, _, ok := c.Session(ts, "TX")
		if d != tc.date || s != tc.session || ok != tc.ok {
			t.Fatalf("%s: %s %s %v", tc.at, d, s, ok)
		}
	}
	if Expiry("202602", c).Format("2006-01-02") != "2026-02-23" {
		t.Fatal("holiday expiry")
	}
	ex := map[string]string{"202610": "2026-10-21", "202611": "2026-11-18", "202612": "2026-12-16"}
	if Near("2026-11-18", ex) != "202611" || Near("2026-11-19", ex) != "202612" {
		t.Fatal("roll")
	}
}
func makeBar(at string, price, vol float64) Bar {
	ts, _ := time.ParseInLocation("2006-01-02 15:04:05", at, Taipei)
	d, s, _, _, _ := testCalendar().Session(ts, "TX")
	return Bar{Product: "TX", Contract: "202611", Date: d, Session: s, Start: ts, End: ts.Add(time.Minute), Open: ptr(price), High: ptr(price + 2), Low: ptr(price - 1), Close: ptr(price + 1), Volume: ptr(vol), Source: "official", Missing: []string{}}
}
func TestNightClosingPrintSurvivesImportAndAggregation(t *testing.T) {
	c := testCalendar()
	const physical = "2026-11-14"
	task := Task{Product: "TX", Dataset: "future_minute", Start: physical, End: physical}
	row := map[string]any{"date": physical, "minute": "05:00:00", "contract_date": "202611", "open": 100.0, "max": 100.0, "min": 100.0, "close": 100.0, "volume": 2.0}
	bars, _ := Normalize(task, []map[string]any{row}, c)
	if len(bars) != 1 || bars[0].Date != "2026-11-16" || bars[0].Session != "night" || *bars[0].Volume != 1 {
		t.Fatal(bars)
	}
	for _, n := range []int{1, 5, 60} {
		out := Aggregate(bars, n, c, Day("2026-11-17"))
		if len(out) != 1 || out[0].Volume == nil || *out[0].Volume != 1 {
			t.Fatal(n, out)
		}
	}
	if _, _, _, _, ok := c.Session(stamp(physical, "05:00:01"), "TX"); ok {
		t.Fatal("opened trading past close")
	}
	missing, _ := minuteGaps("TX", physical, nil, c, Day("2026-11-17"))
	for _, b := range missing {
		if b.Start.Equal(bars[0].Start) {
			t.Fatal("required a closing print where none was published")
		}
	}
}

func TestAllIntervalsNeverCrossSessionOrContract(t *testing.T) {
	c := testCalendar()
	for _, n := range []int{1, 5, 10, 15, 30, 60} {
		rows := []Bar{}
		for i := 0; i < 61; i++ {
			rows = append(rows, makeBar(Day("2026-11-11").Add(525*time.Minute+time.Duration(i)*time.Minute).Format("2006-01-02 15:04:05"), 100+float64(i), 2))
		}
		out := Aggregate(rows, n, c, Day("2026-11-13"))
		if len(out) != (60/n+1) || *out[0].Volume != float64(n*2) || *out[0].Open != 100 || *out[0].Close != 100+float64(n) || out[0].Start.Hour() != 8 || out[0].Start.Minute() != 45 {
			t.Fatalf("n=%d %+v", n, out[0])
		}
	}
	rows := []Bar{makeBar("2026-11-11 08:45:00", 100, 1), makeBar("2026-11-11 08:47:00", 110, 2), makeBar("2026-11-11 15:00:00", 120, 3)}
	out := Aggregate(rows, 5, c, Day("2026-11-13"))
	if len(out) != 2 || len(out[0].Missing) == 0 || out[0].Date == out[1].Date {
		t.Fatal("gap/session", out)
	}
	rows[1].Contract = "202612"
	out = Aggregate(rows, 60, c, Day("2026-11-13"))
	if len(out) != 3 {
		t.Fatal("contract was merged")
	}
}
func TestNormalizationUnitsAndIndexFiltering(t *testing.T) {
	c := testCalendar()
	rows := []map[string]any{{"date": "2026-11-10", "minute": "15:00:00", "contract_date": "202611", "open": 42503., "high": 42533., "low": 42450., "close": 42460., "volume": 536.}, {"date": "2026-11-10", "minute": "15:00:00", "contract_date": "202611/202612", "open": 1.}}
	b, _ := Normalize(Task{Product: "TX", Dataset: "future_minute", Start: "2026-11-10", End: "2026-11-10"}, rows, c)
	if len(b) != 1 || *b[0].Volume != 268 || b[0].Date != "2026-11-11" {
		t.Fatal(b)
	}
	rows = []map[string]any{{"date": "2026-11-11", "time": "13:30:00", "stock_id": "TPExIndex", "kind": "tpex", "price": 344.11}, {"date": "2026-11-11", "time": "13:30:00", "stock_id": "TPExReturnIndex", "kind": "tpex", "price": 999.}}
	b, _ = Normalize(Task{Product: "TPEX", Dataset: "tpex_minute", Start: "2026-11-11", End: "2026-11-11"}, rows, c)
	if len(b) != 1 || b[0].Volume != nil || *b[0].Close != 344.11 {
		t.Fatal(b)
	}
}
func TestCombinedUsesNightOpenAndDaySettlement(t *testing.T) {
	n := makeBar("2026-11-10 15:00:00", 100, 3)
	d := makeBar("2026-11-11 08:45:00", 110, 5)
	d.Settlement = ptr(112)
	d.OpenInterest = ptr(77)
	b := DailyCombined([]Bar{n, d})
	if len(b) != 1 || *b[0].Open != 100 || *b[0].Close != 111 || *b[0].Volume != 8 || *b[0].OpenInterest != 77 || *b[0].Settlement != 112 || len(b[0].Missing) > 0 {
		t.Fatal(b)
	}
	if len(DailyCombined([]Bar{d})[0].Missing) == 0 {
		t.Fatal("missing night hidden")
	}
}
func TestSourceHTTPContractAndFailures(t *testing.T) {
	for _, status := range []int{200, 401, 429, 500} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("dataset") != "TaiwanFuturesKBar" || r.URL.Query().Has("end_date") || r.URL.Query().Get("data_id") != "TX" {
				t.Error("query contract", r.URL.RawQuery)
			}
			w.WriteHeader(status)
			if status == 200 {
				w.Write([]byte(`{"status":200,"data":[{"date":"2026-11-10","contract_date":"202611","minute":"15:00:00","open":10,"high":12,"low":9,"close":11,"volume":8}]}`))
			} else {
				w.Write([]byte(`{"status":500,"msg":"upstream failure"}`))
			}
		}))
		client := provider.New("fixture")
		client.HTTP = srv.Client()
		client.BaseURL = srv.URL + "/data"
		task := Task{Dataset: "future_minute", Product: "TX", Start: "2026-11-10", End: "2026-11-10"}
		endpoint, q := Query(task)
		rows, e := client.Request(context.Background(), endpoint, q)
		if status == 200 {
			if e != nil || len(rows) != 1 {
				t.Fatal(e, rows)
			}
			b, _ := Normalize(task, rows, testCalendar())
			if math.Abs(*b[0].Volume-4) > 1e-9 {
				t.Fatal(b)
			}
		} else if e == nil {
			t.Fatal("failed source accepted", status)
		}
		srv.Close()
	}
}
func TestExpiryShortDayAndClosedNight(t *testing.T) {
	c := testCalendar()
	_, _, _, end, ok := c.ContractSession(stamp("2026-11-18", "13:29"), "TX", "202611")
	if !ok || end.Format("15:04") != "13:30" {
		t.Fatal("expiry close", end, ok)
	}
	_, _, _, _, ok = c.ContractSession(stamp("2026-11-18", "13:44"), "TX", "202611")
	if ok {
		t.Fatal("expired contract still trading")
	}
	c["expiry:202602:2026-02-11"] = true
	_, _, _, _, ok = c.ContractSession(stamp("2026-02-11", "15:00"), "TX", "202602")
	if ok {
		t.Fatal("actual expiry evidence was ignored after settlement")
	}
	d := makeBar("2026-02-23 08:45:00", 100, 1)
	if len(DailyCombined([]Bar{d}, c)[0].Missing) == 0 {
		t.Fatal("preholiday night is required")
	}
	c["2026-02-11:night_closed"] = true // Explicit closure evidence, not inferred from 封關.
	if len(DailyCombined([]Bar{d}, c)[0].Missing) > 0 {
		t.Fatal("explicit night closure was ignored")
	}
}

func TestExplicitHistoricalCalendarClosesExceptionalWeekdays(t *testing.T) {
	rows := []map[string]any{{"date": "2026-10-22"}, {"date": "2026-10-27"}}
	c, _, _, err := historicalCalendar(rows, Day("2026-10-28"))
	if err != nil || c["2026-10-23"] || c["2026-10-26"] || !c["2026-10-27"] {
		t.Fatal(c, err)
	}
	if _, exists := c["2026-10-28"]; exists {
		t.Fatal("unknown dates turned into closures")
	}
	date, _, _, _, ok := c.Session(stamp("2026-10-22", "15:00"), "TX")
	if !ok || date != "2026-10-27" {
		t.Fatal(date, ok)
	}
	if calendarTaskClosed(Task{Dataset: "future_minute", Start: "2026-10-23", End: "2026-10-23"}, c) {
		t.Fatal("previous night still trades on holiday morning")
	}
	if !calendarTaskClosed(Task{Dataset: "future_minute", Start: "2026-10-24", End: "2026-10-24"}, c) {
		t.Fatal("no physical session after a fully closed day")
	}
}
