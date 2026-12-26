package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"

	"twstock/internal/realtime"
)

// One calculation reads the minutes of a stock once for all its intervals,
// and every interval gets the candles it got when each read for itself.
func TestPineMinutePagesAreShared(t *testing.T) {
	snapshot, _ := loadPineMinuteSnapshot(t, "pine-site-taiwan-lower-timeframes-20261124.json.gz")
	f := recoverySetup(t)
	seedPineMinuteSnapshot(t, f, snapshot)
	var owner int64
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT min(id) FROM users WHERE status='active'`).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	read, err := f.app.PineScreenReader()(context.Background(), owner)
	if err != nil {
		t.Fatal(err)
	}
	items := func(ctx context.Context, path string) []byte {
		t.Helper()
		status, body := read(ctx, path)
		var answer struct {
			Items json.RawMessage `json:"items"`
		}
		if err := json.Unmarshal(body, &answer); err != nil || status != 200 {
			t.Fatalf("%s: %d %v", path, status, err)
		}
		return answer.Items
	}
	paths := []string{}
	for _, symbol := range []string{"2330", "3321", "00662"} {
		for _, interval := range []int{15, 1, 5, 60, 1} {
			path := pineContinuousMinuteURL(symbol, snapshot.Cutoff, interval)
			paths = append(paths, path, path[:len(path)-len("&include_closing_auction=false")])
		}
	}
	apart := map[string][]byte{}
	for _, path := range paths {
		apart[path] = items(context.Background(), path)
		if len(apart[path]) < 1000 {
			t.Fatalf("%s: too few candles", path)
		}
	}
	one := realtime.WithPages(context.Background())
	for range 2 {
		for _, path := range paths {
			if !bytes.Equal(items(one, path), apart[path]) {
				t.Fatalf("%s: other candles from the shared minutes", path)
			}
		}
		// The second round has nothing left in the database to read.
		f.sql(t, `DELETE FROM official_minutes`)
		f.sql(t, `DELETE FROM sampled_minutes`)
	}
	if got := items(realtime.WithPages(context.Background()), paths[0]); string(got) != "[]" {
		t.Fatal("another calculation took the minutes of this one")
	}
}

// The ends of a stock's minutes, found from the index, are the ones the whole
// history gives: an official file counts by its rows, the samples only on
// days without one, and neither where no trade is left.
func TestCandleDateReadsTheEndsOfTheHistory(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) SELECT s,s,'twse','stock' FROM unnest(ARRAY['8101','8102','8103','8104','8105']) s`)
	f.sql(t, `CREATE TABLE candle_date_samples PARTITION OF sampled_minutes DEFAULT`)
	official := func(symbol, date, session string, close int) {
		f.sql(t, `INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
			VALUES($1,$2::text::date,($2::text::date+time '10:00') AT TIME ZONE 'Asia/Taipei',$3,$4,$4,$4,$4,1,1)`, symbol, date, session, close)
	}
	day := func(symbol, date string) {
		f.sql(t, `INSERT INTO official_minute_days(symbol,date,row_count,revision) VALUES($1,$2::text::date,1,1)`, symbol, date)
	}
	sampled := func(symbol, date, session string, close int, missing bool) {
		f.sql(t, `INSERT INTO sampled_minutes(symbol,date,minute,session,open,high,low,close,volume,first_at,last_at,missing)
			VALUES($1,$2::text::date,($2::text::date+time '10:00') AT TIME ZONE 'Asia/Taipei',$3,$4,$4,$4,$4,1,now(),now(),$5)`, symbol, date, session, close, missing)
	}
	// Official days in the middle, samples on both sides and on a covered day.
	for _, d := range []string{"2026-03-03", "2026-03-04", "2026-03-06"} {
		official("8101", d, "regular", 10)
		day("8101", d)
	}
	for _, d := range []string{"2026-03-02", "2026-03-04", "2026-03-05", "2026-03-09"} {
		sampled("8101", d, "regular", 10, false)
	}
	// An official file without a trade hides that day's samples.
	sampled("8102", "2026-03-02", "regular", 10, false)
	official("8102", "2026-03-03", "regular", 0)
	day("8102", "2026-03-03")
	sampled("8102", "2026-03-03", "regular", 10, false)
	sampled("8102", "2026-03-04", "regular", 10, true)
	// The ends are after-hours only, or have no price.
	official("8103", "2026-03-02", "afterhours", 10)
	official("8103", "2026-03-03", "regular", 10)
	official("8103", "2026-03-04", "afterhours", 10)
	sampled("8103", "2026-03-05", "afterhours", 10, false)
	sampled("8103", "2026-03-06", "regular", 0, false)
	// Samples alone.
	sampled("8104", "2026-03-03", "regular", 10, false)
	sampled("8104", "2026-03-05", "regular", 10, false)

	const whole = `WITH days AS (
      SELECT date FROM official_minutes WHERE symbol=$1 AND ($3 OR session='regular') AND close>0
      UNION ALL SELECT m.date FROM sampled_minutes m WHERE symbol=$1 AND ($3 OR session='regular') AND close>0 AND NOT missing
        AND NOT EXISTS (SELECT 1 FROM official_minute_days d WHERE d.symbol=m.symbol AND d.date=m.date)
    ) SELECT COALESCE((max(date) FILTER(WHERE date<=$2::date))::text,''),COALESCE(min(date)::text,'') FROM days`
	seen := map[string]bool{}
	for _, symbol := range []string{"8101", "8102", "8103", "8104", "8105"} {
		for _, date := range []string{"2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06", "2026-03-09", "2026-03-10"} {
			for _, late := range []string{"false", "true"} {
				var last, first string
				if err := f.app.S.DB.QueryRow(context.Background(), whole, symbol, date, late == "true").Scan(&last, &first); err != nil {
					t.Fatal(err)
				}
				status, got := otpHTTP(t, f.client, f.srv.URL, "GET", "/realtime/candles/"+symbol+"/date?date="+date+"&afterhours="+late, nil)
				text := func(v any) string { s, _ := v.(string); return s }
				if status != 200 || text(got["date"]) != last || text(got["first"]) != first {
					t.Fatalf("%s %s %s: %d %v, want %q and %q", symbol, date, late, status, got, last, first)
				}
				seen[symbol+last+first] = true
			}
		}
	}
	if len(seen) < 18 {
		t.Fatalf("only %d different answers", len(seen))
	}
}
