package httpapi

import "testing"

func TestListingCountsAndFilters(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on) VALUES
 ('1111','current','twse','stock',CURRENT_DATE-10,NULL),
 ('2222','history','tpex','stock',CURRENT_DATE-20,CURRENT_DATE),
 ('3333','future','emerging','stock',CURRENT_DATE+1,NULL),
 ('4444','unknown IPO','twse','stock',NULL,NULL),
 ('0050','ETF','twse','etf',CURRENT_DATE,NULL),
 ('5555','future termination','twse','stock',CURRENT_DATE-10,CURRENT_DATE+1),
 ('IX','index','index','index',NULL,NULL);
 INSERT INTO settings(key,value) VALUES('official_listing_audit','{"as_of":"2026-11-15","total":4,"symbols":["1111"],"excluded":[]}');`)
	before := f.count(t, "SELECT count(*) FROM instruments")
	get := func(path string) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != 200 {
			t.Fatal(status, out)
		}
		return out
	}
	for _, date := range []string{"2020-01-01", "2030-01-01"} {
		stats := get("/overview?date=" + date)["stats"].(map[string]any)
		for key, want := range map[string]float64{"instruments": 6, "current_instruments": 4, "historical_instruments": 1, "upcoming_instruments": 1} {
			if stats[key] != want {
				t.Fatalf("%s: %v != %v", key, stats[key], want)
			}
		}
		if audit := stats["listing_audit"].(map[string]any); audit["symbols"] != nil || audit["excluded"] != nil {
			t.Fatal("overview should return compact audit metadata")
		}
	}
	for filter, want := range map[string]float64{"": 6, "current": 4, "historical": 1, "upcoming": 1} {
		out := get("/instruments?date=2020-01-01&listing=" + filter)
		if out["total"] != want {
			t.Fatalf("%s: %v != %v", filter, out["total"], want)
		}
	}
	if out := get("/instruments?listing=historical&q=2222"); out["total"] != float64(1) {
		t.Fatal("history must remain searchable", out)
	}
	status, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/instruments?listing=invalid", nil)
	if status != 400 {
		t.Fatal("invalid filter", status)
	}
	if f.count(t, "SELECT count(*) FROM instruments") != before {
		t.Fatal("listing queries must preserve history")
	}
}
