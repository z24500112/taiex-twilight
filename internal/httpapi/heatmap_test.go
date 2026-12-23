package httpapi

import (
	"os"
	"testing"

	"twstock/internal/store"
)

func TestNarrowIndustry(t *testing.T) {
	for _, c := range []struct {
		in   []string
		want string
	}{
		{[]string{"電子工業", "半導體業"}, "半導體業"}, {[]string{"半導體業", "電子工業"}, "半導體業"},
		{[]string{"電子工業"}, "其他電子業"}, {[]string{"其他電子類"}, "其他電子業"},
		{[]string{"化學生技醫療", "化學工業"}, "化學工業"}, {[]string{"化學生技醫療"}, "生技醫療業"},
		{[]string{"創新板股票", "創新版股票", "汽車工業"}, "汽車工業"}, {[]string{"創新板股票"}, "創新板"},
		{[]string{"其他", "創新板股票"}, "創新板"}, {[]string{"其他"}, "其他"},
		{[]string{"數位雲端類", "電子商務業"}, "數位雲端"}, {[]string{"金融業"}, "金融保險"}, {[]string{"", " "}, ""}, {nil, ""},
	} {
		if got := narrowIndustry(c.in); got != c.want {
			t.Errorf("%v: %q, want %q", c.in, got, c.want)
		}
	}
}

// Until something trades today the map keeps the trading day before (user,
// 2026-12-24), and any earlier one can be asked for.
func TestHeatmapDays(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	now := store.TaipeiNow()
	day := func(back int) string { return now.AddDate(0, 0, -back).Format("2006-01-02") }
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES('9001','甲','twse','stock','半導體業'),('9002','乙','tpex','stock','鋼鐵工業'),('9003','丙','emerging','stock','其他')`)
	for _, back := range []int{2, 3, 6} {
		f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) VALUES('9001',$1::date,100,112,99,110,1000,110000,10,'twse','test',1),('9002',$1::date,50,50,45,45,1000,45000,-5,'tpex','test',1),('9003',$1::date,20,20,20,20,1000,20000,0,'emerging','test',1)`, day(back))
	}
	// Yesterday's last quotes, and today's before the open: no trade yet.
	quote := func(symbol string, back int, amount string) {
		f.sql(t, `INSERT INTO realtime_quotes(symbol,trading_date,source_time,fetched_at,payload) VALUES($1,$2::date,$3,$3,jsonb_build_object('symbol',$1::text,'name','甲','close',111,'change',1,'change_rate',0.91,'total_amount',$4::numeric))
			ON CONFLICT(symbol) DO UPDATE SET trading_date=excluded.trading_date,source_time=excluded.source_time,payload=excluded.payload`, symbol, day(back), now.AddDate(0, 0, -back), amount)
	}
	quote("9001", 0, "0")
	get := func(query string, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/realtime/heatmap?"+query, nil)
		if status != want {
			t.Fatal(status, out)
		}
		return out
	}
	days := func(out map[string]any) string {
		text := out["date"].(string) + ":"
		for _, d := range out["days"].([]any) {
			text += " " + d.(string)
		}
		return text
	}
	past := " " + day(2) + " " + day(3) + " " + day(6)
	out := get("", 200)
	items := out["items"].([]any)
	if days(out) != day(2)+":"+past || out["today"] != day(0) || len(items) != 2 {
		t.Fatal(days(out), len(items))
	}
	if x := items[0].(map[string]any); x["symbol"] != "9001" || x["change_rate"] != 10. || x["value"] != 110000. || x["industry"] != "半導體業" || x["trading_date"] != day(2) || x["market"] != "twse" {
		t.Fatal(x)
	}
	if x := items[1].(map[string]any); x["change_rate"] != -10. {
		t.Fatal(x)
	}
	// An earlier day of those kept; another is refused.
	if out = get("date="+day(6)+"&market=emerging", 200); days(out) != day(6)+":"+past || len(out["items"].([]any)) != 1 {
		t.Fatal(days(out), out["items"])
	}
	get("date="+day(5), 400)
	get("date=yesterday", 400)
	// The first trade makes it today; the day before stays one step back.
	quote("9001", 0, "111000")
	if out = get("", 200); days(out) != day(0)+": "+day(0)+past || len(out["items"].([]any)) != 1 || out["items"].([]any)[0].(map[string]any)["close"] != 111. {
		t.Fatal(days(out), out["items"])
	}
	if out = get("date="+day(2), 200); days(out) != day(2)+": "+day(0)+past || len(out["items"].([]any)) != 2 {
		t.Fatal(days(out))
	}
	// A market nothing has traded on yet keeps its own day before.
	if out = get("market=emerging", 200); days(out) != day(2)+":"+past {
		t.Fatal(days(out))
	}
	// Twenty days, today with them.
	f.sql(t, `INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision) SELECT '9001',$1::date-n,100,100,100,100,1000,100000,0,'twse','test',1 FROM generate_series(10,60) n`, day(0))
	if out = get("", 200); len(out["days"].([]any)) != 20 {
		t.Fatal(len(out["days"].([]any)))
	}
}
