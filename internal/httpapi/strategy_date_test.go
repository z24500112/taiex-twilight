package httpapi

import (
	"testing"
	"twstock/internal/research"
)

func TestStrategyDateOfficialMinutesBeforeDailyClose(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','date fixture','twse','stock');
    CREATE TABLE preview_date_samples PARTITION OF sampled_minutes DEFAULT;
    INSERT INTO official_minutes(symbol,date,minute,session,open,high,low,close,volume,revision)
      VALUES ('2330','2026-11-03','2026-11-03 09:00+08','regular',100,101,99,100,1000,1);
    INSERT INTO sampled_minutes(symbol,date,minute,session,open,high,low,close,volume,first_at,last_at)
      VALUES ('2330','2026-11-04','2026-11-04 09:00+08','regular',100,101,99,100,1000,'2026-11-04 09:00+08','2026-11-04 09:00+08')`)
	d := research.DefaultDefinition()
	d.Type, d.Interval = "intraday", 1
	preview := func(day string) (int, map[string]any) {
		return otpHTTP(t, f.client, f.srv.URL, "POST", "/strategies/preview", map[string]any{"date": day, "symbol": "2330", "definition": d})
	}
	if code, out := preview("2026-11-03"); code != 200 || out["date"] != "2026-11-03T09:01" {
		t.Fatal(code, out)
	}
	if code, out := preview("2026-11-04"); code != 404 {
		t.Fatal("sampled-only day used for an official preview", code, out)
	}
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/realtime/candles/2330/date?date=2026-11-08", nil)
	if code != 200 || out["date"] != "2026-11-04" {
		t.Fatal(code, out)
	}
}
