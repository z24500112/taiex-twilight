package httpapi

import (
	"context"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"testing"

	"twstock/internal/marketcalendar"
)

// calendarPages answers the calendar's sources from its own tests' pages.
type calendarPages struct{}

func (calendarPages) RoundTrip(r *http.Request) (*http.Response, error) {
	address, name := r.URL.String(), ""
	if m := regexp.MustCompile(`holidaySchedule\?date=(\d{4})`).FindStringSubmatch(address); m != nil {
		name = "schedule-" + m[1] + ".json"
	}
	for part, file := range map[string]string{"TWT48U_ALL": "dividends-twse.json", "tpex_exright": "dividends-tpex.json"} {
		if strings.Contains(address, part) {
			name = file
		}
	}
	body := []byte(`{"stat":"ok","data":[]}`)
	if raw, err := os.ReadFile("../marketcalendar/testdata/" + name); name != "" && err == nil {
		body = raw
	}
	return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(string(body))), Request: r}, nil
}

// seedCalendar gives TestSitePreview the exchange's schedules of 2021 to 2027
// and its lists of ex-dates, and the watched stocks some days of their own.
func seedCalendar(t *testing.T, f *recoveryFixture) {
	t.Helper()
	k := &marketcalendar.Keeper{S: f.app.S, Source: marketcalendar.Source{HTTP: &http.Client{Transport: calendarPages{}}}}
	for name, err := range k.Poll(context.Background()) {
		if err != nil && name != "work" {
			t.Fatal(name, err)
		}
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) SELECT 'MOPSInvestorConference',w.symbol,d.day::date,'calendar',jsonb_build_object('name','示範','time',d.clock,'place','線上法說會'),1
 FROM (SELECT DISTINCT symbol FROM watchlists WHERE user_id=$1 LIMIT 4) w, (VALUES ('2026-10-15','14:00'),('2027-01-14','14:00')) d(day,clock) ON CONFLICT DO NOTHING`, f.uid)
	f.sql(t, `INSERT INTO dividend_forecasts(market,symbol,date,kind,name,cash,stock) SELECT 'twse',symbol,'2026-10-23','權息','示範',2.5,1 FROM (SELECT DISTINCT symbol FROM watchlists WHERE user_id=$1 LIMIT 2) w ON CONFLICT DO NOTHING`, f.uid)
}
