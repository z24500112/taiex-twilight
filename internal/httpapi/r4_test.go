package httpapi

import (
	"testing"
)

func TestR4ReadingFollowsTheChosenDate(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	get := func(path string) (int, map[string]any) {
		return otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
	}
	// Before the import there is nothing to show.
	status, body := get("/market-data/r4")
	if status != 200 || body["reading"] != nil || body["pending"] != nil {
		t.Fatal(status, body)
	}
	for _, d := range []string{"2026-12-01", "2026-12-03", "2026-12-04"} {
		f.sql(t, `INSERT INTO r4_daily(date,payload,engine) VALUES($1::date,jsonb_build_object('asOf',$1::text),'test')`, d)
	}
	f.sql(t, `INSERT INTO r4_runs(date,missing,reason,attempts,next_attempt) VALUES('2026-12-07',ARRAY['marketCap','margin'],'必要資料未齊',3,now())`)
	asOf := func(b map[string]any) any {
		if r, ok := b["reading"].(map[string]any); ok {
			return r["asOf"]
		}
		return nil
	}
	for _, c := range []struct {
		query, asOf, pending string
	}{
		{"", "2026-12-04", "2026-12-07"},       // latest, with the day after it still waiting
		{"?date=2026-12-03", "2026-12-03", ""}, // the day itself
		{"?date=2026-12-02", "2026-12-01", ""}, // a day without a reading falls back to the earlier one
		{"?date=2026-11-30", "", ""},           // before the first reading
		{"?date=2026-12-08", "2026-12-04", "2026-12-07"},
		{"?date=2026-12-05", "2026-12-04", ""}, // the waiting day is after the chosen date
	} {
		status, body = get("/market-data/r4" + c.query)
		if status != 200 {
			t.Fatal(c.query, status, body)
		}
		if got := asOf(body); (c.asOf == "" && got != nil) || (c.asOf != "" && got != c.asOf) {
			t.Errorf("%s: reading of %v, want %q", c.query, got, c.asOf)
		}
		p, _ := body["pending"].(map[string]any)
		if (c.pending == "") != (p == nil) || (p != nil && p["date"] != c.pending) {
			t.Errorf("%s: pending %v, want %q", c.query, p, c.pending)
		}
		if p != nil && len(p["missing"].([]any)) != 2 {
			t.Errorf("%s: missing %v", c.query, p["missing"])
		}
		if body["first_date"] != "2026-12-01" || body["latest_date"] != "2026-12-04" {
			t.Errorf("%s: range %v..%v", c.query, body["first_date"], body["latest_date"])
		}
	}
	if status, _ = get("/market-data/r4?date=2026-13-01"); status != 400 {
		t.Fatalf("invalid date answered %d", status)
	}
}
