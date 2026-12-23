package httpapi

import (
	"context"
	"os"
	"testing"
	"time"

	"twstock/internal/research"
	"twstock/internal/store"
)

// 回放測試: a rule on a stock's past days, judged at each scan by what the
// day had seen by then, never by the day's own close.
func TestNotifyReplay(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	f.sql(t, "CREATE TABLE replay_samples PARTITION OF sampled_minutes DEFAULT")
	today := store.TaipeiNow()
	day := func(back int) string { return today.AddDate(0, 0, -back).Format(time.DateOnly) }
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('9981','回放甲','twse','stock'),('9982','回放乙','tpex','stock') ON CONFLICT DO NOTHING`)
	// Sixty days at 100, the last three ending at 110, 100 and 108.
	f.sql(t, `INSERT INTO calendar(market,date,is_open,source) SELECT 'all',$1::date-d,true,'test' FROM generate_series(1,60) d ON CONFLICT DO NOTHING`, day(0))
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,change,volume,amount,market,source,revision)
		SELECT s,$1::date-d,100,112,99,CASE d WHEN 3 THEN 110 WHEN 1 THEN 108 ELSE 100 END,CASE d WHEN 3 THEN 10 WHEN 2 THEN -10 WHEN 1 THEN 8 ELSE 0 END,1000000,100000000,'twse','test',1
		FROM generate_series(1,60) d,unnest(ARRAY['9981','9982']) s`, day(0))
	// Three days ago: 09:05 the first trade at 101, 106 from 10:00, back to 101
	// from 10:30, 110 in the closing auction.
	f.sql(t, `INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
		SELECT '9981',$1::date,($1::date+interval '9 hours'+m*interval '1 minute') AT TIME ZONE 'Asia/Taipei','regular',p,p,p,p,1000,1
		FROM (SELECT m,CASE WHEN m=270 THEN 110 WHEN m BETWEEN 60 AND 89 THEN 106 ELSE 101 END p FROM generate_series(5,270) m WHERE m<265 OR m=270) x`, day(3))
	// Yesterday has only samples: the exchange's running total, 104.9 all day.
	f.sql(t, `INSERT INTO sampled_minutes(symbol,date,minute,session,open,high,low,close,volume,last_total,average,first_at,last_at)
		SELECT '9981',$1::date,($1::date+interval '9 hours'+m*interval '1 minute') AT TIME ZONE 'Asia/Taipei','regular',104.9,104.9,104.9,104.9,0,(m+1)*2000,104.9,now(),now() FROM generate_series(0,264) m`, day(1))

	above := func(price float64) map[string]any {
		return map[string]any{"markets": []string{"twse", "tpex"}, "symbols": []string{}, "sort": map[string]any{"field": "change_rate"}, "descending": true,
			"condition": map[string]any{"op": "and", "children": []any{map[string]any{"op": "gt", "left": map[string]any{"field": "close"}, "right": map[string]any{"value": price}}}}}
	}
	ask := func(path string, change map[string]any, want int) map[string]any {
		t.Helper()
		body := map[string]any{"definition": above(105), "interval_minutes": 5, "start_time": "09:00", "end_time": "13:30", "symbol": "9981", "days": 3}
		for k, v := range change {
			body[k] = v
		}
		status, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/notify/rules/replay"+path, body)
		if status != want {
			t.Fatal(path, change, status, out)
		}
		return out
	}

	out := ask("", nil, 200)
	days := out["days"].([]any)
	if out["name"] != "回放甲" || out["in_scope"] != true || len(days) != 3 || out["scans_a_day"] != 55. || len(out["daily"].([]any)) != 60 {
		t.Fatal(out)
	}
	first, middle, last := days[0].(map[string]any), days[1].(map[string]any), days[2].(map[string]any)
	// The minute of 10:00 is seen by the scan after it: 10:05 of every five.
	if first["source"] != "official" || first["fired"].(map[string]any)["time"] != "10:05" || first["scans"] != 14. {
		t.Fatal(first)
	}
	if middle["source"] != "none" || middle["fired"] != nil || last["source"] != "sampled" || last["fired"] != nil || last["scans"] != 55. {
		t.Fatal(middle, last)
	}
	if fired := ask("", map[string]any{"interval_minutes": 1}, 200)["days"].([]any)[0].(map[string]any)["fired"].(map[string]any); fired["time"] != "10:01" || fired["close"] != 106. {
		t.Fatal(fired)
	}

	// Scan by scan: nothing before the first trade, then the day so far. The
	// close of 110 is the auction's, after the last scan.
	one := ask("/day", map[string]any{"date": day(3)}, 200)
	scans := one["scans"].([]any)
	at := func(i int) map[string]any { return scans[i].(map[string]any) }
	if len(scans) != 55 || at(0)["status"] != "unknown" || at(1)["status"] != "unknown" || at(1)["close"] != nil || at(2)["close"] != 101. || at(2)["status"] != "unmatched" {
		t.Fatal(at(0), at(1), at(2))
	}
	if at(13)["status"] != "matched" || at(13)["high"] != 106. || at(13)["volume"] != 60000. || at(18)["status"] != "matched" || at(19)["status"] != "unmatched" || at(19)["high"] != 106. || at(54)["close"] != 101. {
		t.Fatal(at(13), at(18), at(19), at(54))
	}
	check := at(13)["conditions"].(map[string]any)["children"].([]any)[0].(map[string]any)
	if check["left"] != 106. || check["right"] != 105. || check["result"] != true {
		t.Fatal(check)
	}
	if rate := at(13)["change_rate"].(float64); rate < 0.0599 || rate > 0.0601 {
		t.Fatal(rate)
	}
	if one["reference"] != 100. || len(one["minutes"].([]any)) != 261 || one["source"] != "official" {
		t.Fatal(one["reference"], len(one["minutes"].([]any)), one["source"])
	}
	// A sampled minute's volume is the exchange's total.
	sampled := ask("/day", map[string]any{"date": day(1)}, 200)["scans"].([]any)[1].(map[string]any)
	if sampled["volume"] != 10000. || sampled["close"] != 104.9 {
		t.Fatal(sampled)
	}

	// 盤中價 fields are read at the scan's time; one of a later time is not in yet.
	timed := above(0)
	timed["condition"] = map[string]any{"op": "and", "children": []any{
		map[string]any{"op": "gt", "left": map[string]any{"field": "intraday_price", "at": research.IntradayLatest}, "right": map[string]any{"value": 105}},
		map[string]any{"op": "gt", "left": map[string]any{"field": "intraday_high", "at": "10:20"}, "right": map[string]any{"value": 105}}}}
	if fired := ask("", map[string]any{"definition": timed}, 200)["days"].([]any)[0].(map[string]any)["fired"].(map[string]any); fired["time"] != "10:20" {
		t.Fatal(fired)
	}

	// Out of the rule's scope it is still tested, and said so.
	scope := above(105)
	scope["markets"] = []string{"tpex"}
	if out := ask("", map[string]any{"definition": scope}, 200); out["in_scope"] != false || out["days"].([]any)[0].(map[string]any)["fired"] == nil {
		t.Fatal(out["in_scope"])
	}
	for _, bad := range []struct {
		change map[string]any
		want   int
	}{{map[string]any{"symbol": " "}, 400}, {map[string]any{"symbol": "0000X"}, 404}, {map[string]any{"interval_minutes": 0}, 400}, {map[string]any{"start_time": "14:00"}, 400},
		{map[string]any{"definition": map[string]any{"markets": []string{}}}, 400}} {
		ask("", bad.change, bad.want)
	}
	ask("/day", map[string]any{"date": day(-2)}, 400)
	var kept int
	if err := f.app.S.DB.QueryRow(context.Background(), `SELECT (SELECT count(*) FROM notify_rules)+(SELECT count(*) FROM notify_deliveries)`).Scan(&kept); err != nil || kept != 0 {
		t.Fatal("a replay leaves nothing", kept, err)
	}
}
