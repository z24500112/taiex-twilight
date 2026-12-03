package httpapi

import "testing"

func TestInstitutionRoundingHistory(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','測試','twse','stock','2000-01-01');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-10-01'::date,'2026-10-30','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO prices(symbol,date,open,high,low,close,volume,market,source,revision) SELECT '2330',date,100,101,99,100,100000,'twse','test',1 FROM calendar;
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT '2330',date,1499,501,500,1200,'test',2 FROM calendar;
 INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-10-01',1000000,'test',2),('2330','2026-10-30',2000000,'test',3);`)
	get := func(params string) map[string]any {
		t.Helper()
		c, v := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/history?end=2026-10-30"+params, nil)
		if c != 200 {
			t.Fatal(c, v)
		}
		return v
	}
	last := func(v map[string]any) map[string]any { a := v["items"].([]any); return a[len(a)-1].(map[string]any) }
	exact := last(get(""))
	rounded := last(get("&foreign_rounding=daily_lots&trust_rounding=daily_lots"))
	for j, n := range []int{1, 5, 10, 20} {
		for _, who := range []string{"foreign", "trust"} {
			e := exact[who].([]any)[j].(map[string]any)
			r := rounded[who].([]any)[j].(map[string]any)
			expected, raw := float64(n)*1000, float64(n)*998
			if who == "trust" {
				expected, raw = -float64(n)*1000, -float64(n)*700
			}
			if r["net_shares"] != expected || r["ratio"] != expected/2000000 || e["net_shares"] != raw {
				t.Fatal(who, n, e, r)
			}
		}
	}
	independent := last(get("&foreign_rounding=daily_lots"))
	if independent["trust"].([]any)[3].(map[string]any)["net_shares"] != -14000. {
		t.Fatal("coupled toggles")
	}
	c, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/history?end=2026-10-30&trust_rounding=bad", nil)
	if c != 400 {
		t.Fatal(c)
	}
	if f.count(t, "SELECT count(*) FROM jobs") != 0 {
		t.Fatal("read queued downloads")
	}
}
