package httpapi

import (
	"context"
	"os"
	"strconv"
	"testing"
)

// seedLate gives the fixture's stocks 八大行庫 except on the last days of
// trading, the very last of which is due in an hour.
func seedLate(t *testing.T, f *recoveryFixture, days int) {
	t.Helper()
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockGovernmentBankBuySell',symbol,date,'late','{"buy":2000,"sell":1000}',1 FROM prices WHERE date>=current_date-30 AND date<(SELECT min(date) FROM (SELECT DISTINCT date FROM prices ORDER BY date DESC LIMIT `+strconv.Itoa(days)+`) d);
	INSERT INTO postclose_days(day,starts_at) SELECT max(date),now()-interval '2 hour' FROM prices ON CONFLICT DO NOTHING;
	INSERT INTO postclose_releases(day,source,dataset,name,due_at) SELECT max(date),'stock','TaiwanStockGovernmentBankBuySell','八大行庫',now()+interval '1 hour' FROM prices ON CONFLICT DO NOTHING`)
}

// Before a screening or a backtest: what its conditions read that is not in
// yet, without starting anything.
func TestRunChecks(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) SELECT (9000+n)::text,'示範'||n,'twse','stock','2000-01-01' FROM generate_series(1,12) n;
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series(current_date-30,current_date,'1 day') d WHERE extract(isodow FROM d)<6 ON CONFLICT DO NOTHING;
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
	 SELECT i.symbol,c.date,50,51,49,50,1000,50000,0,'twse','test',1 FROM instruments i,(SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN current_date-30 AND current_date) c WHERE i.symbol BETWEEN '9001' AND '9012'`)
	seedLate(t, f, 1)
	var last, before string
	if err := f.app.S.DB.QueryRow(ctx, `SELECT max(date)::text,(SELECT max(date)::text FROM prices WHERE date<(SELECT max(date) FROM prices)) FROM prices`).Scan(&last, &before); err != nil {
		t.Fatal(err)
	}
	post := func(path string, body any, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "POST", path, body)
		if status != want {
			t.Fatal(path, status, out)
		}
		return out
	}
	condition := func(field string) map[string]any {
		return map[string]any{"op": "gt", "left": map[string]any{"field": field}, "right": map[string]any{"value": 0}}
	}
	screen := func(field string) map[string]any {
		return map[string]any{"markets": []string{"twse"}, "symbols": []string{}, "condition": condition(field), "sort": map[string]any{"field": "close"}, "descending": true}
	}
	for name, body := range map[string]map[string]any{"latest": {}, "recent": {"recent": 5}, "range": {"start": before, "end": last}} {
		body["definition"] = screen("bank_net")
		out := post("/screening-check", body, 200)
		items := out["items"].([]any)
		if len(items) != 1 || out["end"] != last || out["complete"] != before {
			t.Fatal(name, out)
		}
		day := items[0].(map[string]any)["days"].([]any)[0].(map[string]any)
		if items[0].(map[string]any)["id"] != "bank" || day["date"] != last || day["have"] != 0.0 || day["expected"] != 12.0 || day["state"] != "waiting" || day["due_at"] == nil {
			t.Fatal(name, items)
		}
	}
	if out := post("/screening-check", map[string]any{"definition": screen("close")}, 200); len(out["items"].([]any)) != 0 {
		t.Fatal(out)
	}
	// A mistake in the request is the run's own to report.
	post("/screening-check", map[string]any{"definition": screen("close"), "start": last}, 400)
	var runs int
	if err := f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM screening_runs`).Scan(&runs); err != nil || runs != 0 {
		t.Fatal(runs, err)
	}

	f.sql(t, `DELETE FROM dataset_records WHERE record_key='late' AND date=(SELECT max(date) FROM dataset_records WHERE record_key='late')`)
	definition := map[string]any{"type": "short", "markets": []string{"twse"}, "symbols": []string{"9001"}, "entry": condition("bank_net"), "exit": condition("close"), "sort": map[string]any{"field": "close"}}
	var version, other int64
	if err := f.app.S.DB.QueryRow(ctx, `WITH s AS (INSERT INTO strategies(user_id,name,draft) VALUES($1,'示範',$2) RETURNING id)
	 INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$2 FROM s RETURNING id`, f.uid, definition).Scan(&version); err != nil {
		t.Fatal(err)
	}
	// Before 22:00 a backtest cannot reach today: it ends the trading day before.
	f.sql(t, `DELETE FROM prices WHERE date=current_date`)
	f.sql(t, `DELETE FROM dataset_records WHERE record_key='late' AND date>=(SELECT max(date) FROM prices)`)
	if err := f.app.S.DB.QueryRow(ctx, `SELECT max(date)::text,(SELECT max(date)::text FROM dataset_records WHERE record_key='late') FROM prices`).Scan(&last, &before); err != nil {
		t.Fatal(err)
	}
	out := post("/backtests/check", map[string]any{"version_id": version, "start": "2020-01-01", "end": last}, 200)
	if items := out["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != "bank" || out["complete"] != before || out["start"] != "2020-01-01" || out["wanted"] != "" {
		t.Fatal(out)
	}
	if err := f.app.S.DB.QueryRow(ctx, `WITH u AS (INSERT INTO users(username,password_hash,role,status) VALUES('other','x','member','active') RETURNING id), s AS (INSERT INTO strategies(user_id,name,draft) SELECT id,'他人',$1 FROM u RETURNING id)
	 INSERT INTO strategy_versions(strategy_id,version,definition) SELECT id,1,$1 FROM s RETURNING id`, definition).Scan(&other); err != nil {
		t.Fatal(err)
	}
	post("/backtests/check", map[string]any{"version_id": other, "start": "2020-01-01", "end": last}, 404)
}
