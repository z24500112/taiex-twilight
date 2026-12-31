package httpapi

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/marketcalendar"
	"twstock/internal/notify"
	"twstock/internal/realtime"
)

// calendarSchedule is what the exchange's schedule gives of the end of 2026
// and the beginning of 2027.
func calendarSchedule(t *testing.T, f *recoveryFixture) {
	t.Helper()
	f.sql(t, `INSERT INTO market_closures(date,kind,name,note,source) VALUES
 ('2026-10-25','holiday','臺灣光復暨金門古寧頭大捷紀念日','依規定放假1日。','twse-schedule'),('2026-10-26','holiday','臺灣光復暨金門古寧頭大捷紀念日（補假）','補假1日。','twse-schedule'),
 ('2026-12-25','holiday','行憲紀念日','依規定放假1日。','twse-schedule'),('2027-01-01','holiday','中華民國開國紀念日','依規定放假1日。','twse-schedule'),
 ('2027-02-01','open','農曆春節前最後交易日','','twse-schedule'),('2027-02-02','settlement','不交易，只辦交割','','twse-schedule'),('2027-02-03','settlement','不交易，只辦交割','','twse-schedule'),
 ('2027-02-04','new_year','農曆除夕及春節','','twse-schedule'),('2027-02-05','new_year','農曆除夕及春節','','twse-schedule'),('2027-02-08','new_year','農曆除夕及春節','','twse-schedule'),
 ('2027-02-09','new_year','農曆除夕及春節（補假）','','twse-schedule'),('2027-02-10','new_year','農曆除夕及春節（補假）','','twse-schedule'),('2027-03-01','holiday','和平紀念日（補假）','','twse-schedule')`)
}

func TestMarketCalendar(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	calendarSchedule(t, f)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock') ON CONFLICT DO NOTHING`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('MOPSInvestorConference','2330','2027-01-14','a','{"name":"台積電","time":"14:00","place":"線上"}',1)`)
	get := func(query string, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/market-calendar"+query, nil)
		if status != want {
			t.Fatal(query, status, out)
		}
		return out
	}
	day := func(out map[string]any, date string) map[string]any {
		t.Helper()
		for _, row := range out["days"].([]any) {
			if d := row.(map[string]any); d["date"] == date {
				return d
			}
		}
		t.Fatal("no", date)
		return nil
	}
	out := get("?from=2026-12-27&to=2027-02-06", 200)
	if n := len(out["days"].([]any)); n != 42 {
		t.Fatal(n)
	}
	if d := day(out, "2027-01-01"); d["open"] != false || d["kind"] != "holiday" || d["name"] != "中華民國開國紀念日" {
		t.Fatal(d)
	}
	if d := day(out, "2027-01-02"); d["open"] != false || d["kind"] != "weekend" {
		t.Fatal(d)
	}
	if d := day(out, "2027-02-01"); d["open"] != true || d["kind"] != "open" {
		t.Fatal(d)
	}
	// Another member's stocks are theirs: this one watches none yet.
	if d := day(out, "2027-01-14"); d["events"] != nil {
		t.Fatal(d)
	}
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) VALUES($1,'2330')`, f.uid)
	if d := day(get("?from=2027-01-01&to=2027-01-31", 200), "2027-01-14"); len(d["events"].([]any)) != 1 {
		t.Fatal(d)
	}
	// A year not published is unknown.
	if d := day(get("?from=2028-01-01&to=2028-12-31", 200), "2028-01-03"); d["open"] != nil {
		t.Fatal(d)
	}
	if out = get("", 200); out["days"] != nil || out["summary"].(map[string]any)["text"] == "" {
		t.Fatal(out)
	}
	for _, q := range []string{"?from=2027-01-01", "?from=2027-01-01&to=2026-01-01", "?from=2026-01-01&to=2027-12-31", "?from=x&to=y"} {
		get(q, 400)
	}
}

// 股市休市: told once, to who has it on, and saying when trading resumes.
func TestNotifyClosures(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	calendarSchedule(t, f)
	f.sql(t, `DELETE FROM market_closures WHERE date='2026-10-23'`)
	worker := &notify.Worker{S: f.app.S}
	look := func(clock string) []notify.Delivery {
		t.Helper()
		now, err := time.ParseInLocation("2006-01-02 15:04", clock, realtime.Taipei)
		if err != nil {
			t.Fatal(err)
		}
		told := []notify.Delivery{}
		if err = worker.Closures(ctx, now, func(ctx context.Context, d notify.Delivery) (notify.Delivery, error) {
			d, err := notify.Deliver(ctx, f.app.S, nil, nil, d)
			told = append(told, d)
			return d, err
		}); err != nil {
			t.Fatal(err)
		}
		return told
	}
	one := func(got []notify.Delivery, title, body, date string) {
		t.Helper()
		if len(got) != 1 || got[0].Title != title || got[0].Body != body || got[0].Task == nil || got[0].Task.Kind != "closure" || got[0].Task.Date != date {
			t.Fatalf("%+v", got)
		}
	}
	none := func(clock string) {
		t.Helper()
		if got := look(clock); len(got) != 0 {
			t.Fatalf("%s: %+v", clock, got)
		}
	}

	// A typhoon, the evening before: not while it is only expected.
	f.sql(t, `INSERT INTO market_closures(date,kind,state,name,source) VALUES('2026-10-23','disaster','expected','天然災害','dgpa')`)
	none("2026-10-22 19:50")
	f.sql(t, `UPDATE market_closures SET state='confirmed',source='twse-news',name='薔琵颱風' WHERE date='2026-10-23'`)
	one(look("2026-10-22 20:15"), "股市休市：10/23（五）薔琵颱風休市", "證交所公告，因薔琵颱風，10/23（五）臺股休市一天。連同光復節，10/27（二）恢復開盤。", "2026-10-23")
	none("2026-10-22 20:16")
	none("2026-10-23 14:30") // a day without trading tells of no holiday
	none("2026-10-24 14:30")

	// A holiday, on the last trading day before it, after the close.
	none("2026-12-31 13:59")
	one(look("2026-12-31 14:00"), "股市休市：1/1（五）元旦休市", "今天是放假前最後一個交易日。1/1（五）元旦休市，1/4（一）開盤。", "2027-01-01")
	none("2026-12-31 14:01")
	none("2027-01-04 14:00")
	none("2027-01-29 14:00") // the Friday before: 2/1 still trades
	one(look("2027-02-01 14:30"), "股市休市：2/2（二）～2/10（三）春節休市", "今天是放假前最後一個交易日。2/2（二）～2/10（三）春節休市，2/11（四）開盤。", "2027-02-02")
	// Before a Monday's holiday, on the Friday; not once the night has come.
	none("2027-02-26 21:00")
	one(look("2027-02-26 20:59"), "股市休市：3/1（一）和平紀念日休市", "今天是放假前最後一個交易日。3/1（一）和平紀念日休市，3/2（二）開盤。", "2027-03-01")

	// Off for who turned it off.
	if status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/notify/tasks", nil); status != 200 || out["tasks"].(map[string]any)["closure"].(map[string]any)["end"] != true {
		t.Fatal(status, out)
	}
	if status, out := otpHTTP(t, f.client, f.srv.URL, "PUT", "/notify/tasks/closure", map[string]any{"end": false, "channels": []string{"browser"}, "min_seconds": 0}); status != 200 {
		t.Fatal(status, out)
	}
	f.sql(t, `INSERT INTO market_closures(date,kind,name,source) VALUES('2027-07-15','disaster','天然災害','twse-news')`)
	none("2027-07-14 20:15")
	if n := f.count(t, `SELECT count(*) FROM closure_notices WHERE date='2027-07-15'`); n != 1 {
		t.Fatal("it would be told later", n)
	}
	// Told in the morning as well, and no more once the day has gone by.
	if status, out := otpHTTP(t, f.client, f.srv.URL, "PUT", "/notify/tasks/closure", map[string]any{"end": true, "channels": []string{"browser"}, "min_seconds": 0}); status != 200 {
		t.Fatal(status, out)
	}
	f.sql(t, `INSERT INTO market_closures(date,kind,name,source) VALUES('2027-08-10','disaster','天然災害','twse-news'),('2027-08-12','disaster','天然災害','twse-news')`)
	f.sql(t, `INSERT INTO closure_notices(user_id,date,kind) VALUES($1,'2027-08-12','disaster')`, f.uid)
	one(look("2027-08-10 06:10"), "股市休市：8/10（二）天然災害休市", "證交所公告，因天然災害，8/10（二）臺股休市一天。8/11（三）恢復開盤。", "2027-08-10")
	none("2027-08-12 15:00")
	var task []byte
	if err := f.app.S.DB.QueryRow(ctx, `SELECT task FROM notify_deliveries ORDER BY id DESC LIMIT 1`).Scan(&task); err != nil {
		t.Fatal(err)
	}
	var ref map[string]any
	if json.Unmarshal(task, &ref); ref["kind"] != "closure" || ref["date"] != "2027-08-10" {
		t.Fatal(string(task))
	}
}

// A typhoon's day is a holiday to the rest of the site: the quotes, the
// session, the next trading day and the evening's work all go by the
// calendars Close writes.
func TestATyphoonClosesTheSite(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	noon := time.Date(2027, 7, 15, 11, 0, 0, 0, realtime.Taipei)
	f.sql(t, `INSERT INTO market_calendar(date,is_open,source) SELECT d,extract(isodow FROM d)<6,'國內市場年度休市表＋臺指期交易規則' FROM generate_series('2027-07-12'::date,'2027-07-20'::date,'1 day') d`)
	if open, _, err := f.app.S.MarketSession(ctx, noon); err != nil || !open {
		t.Fatal(open, err)
	}
	if err := marketcalendar.Close(ctx, f.app.S, "2027-07-15", "示範颱風"); err != nil {
		t.Fatal(err)
	}
	if err := marketcalendar.Close(ctx, f.app.S, "2027-07-15", "示範颱風"); err != nil {
		t.Fatal(err)
	}
	if open, closed, err := f.app.S.MarketSession(ctx, noon); err != nil || open || closed {
		t.Fatal(open, closed, err)
	}
	var next string
	if err := f.app.S.DB.QueryRow(ctx, `SELECT min(date)::text FROM market_calendar WHERE is_open AND date>'2027-07-14'`).Scan(&next); err != nil || next != "2027-07-16" {
		t.Fatal(next, err)
	}
	if n := f.count(t, `SELECT count(*) FROM market_holidays WHERE date='2027-07-15' AND description='示範颱風休市'`) + f.count(t, `SELECT count(*) FROM calendar WHERE date='2027-07-15' AND market='all' AND NOT is_open`); n != 2 {
		t.Fatal(n)
	}
	// The quotes' collector rests, and the evening goes by the day before.
	f.sql(t, `UPDATE providers SET enabled=true,sponsor_verified=true,realtime_enabled=true,encrypted_token='x' WHERE id='finmind'`)
	if err := (&realtime.Collector{S: f.app.S}).Poll(ctx, noon); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := f.app.S.DB.QueryRow(ctx, `SELECT value::text FROM realtime_state WHERE id='collector'`).Scan(&state); err != nil || !strings.Contains(state, "今日休市") {
		t.Fatal(state, err)
	}
	if day, _, err := notify.AutoDay(ctx, f.app.S, noon.Add(8*time.Hour)); err != nil || day != "2027-07-14" {
		t.Fatal(day, err)
	}
}
