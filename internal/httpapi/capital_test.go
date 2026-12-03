package httpapi

import (
	"context"
	"fmt"
	"testing"
	"twstock/internal/research"
)

func TestCapitalBandsAndScreenSnapshot(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	api := func(path string) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 {
			t.Fatal(path, code, out)
		}
		return out
	}
	amounts := []int64{999999999, 1000000000, 1000000001, 1999999999, 2000000000, 2000000001, 4999999999, 5000000000, 5000000001}
	tiers := []string{"small", "small", "mid_small", "mid_small", "mid_small", "medium", "medium", "large", "large"}
	for n, amount := range amounts {
		symbol := fmt.Sprint(8100 + n)
		f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES ($1,$1,'twse','stock','2020-01-01')`, symbol)
		f.sql(t, `INSERT INTO company_capital VALUES($1,'2026-11-02','twse',$2)`, symbol, amount)
		if got := api("/instruments/" + symbol + "?date=2026-11-03"); got["capital_tier"] != tiers[n] || got["paid_capital"] != float64(amount) {
			t.Fatal(got)
		}
	}
	f.sql(t, `INSERT INTO company_capital VALUES('8102','2026-11-09','twse',6000000000);
       INSERT INTO instruments(symbol,name,kind,market) VALUES('0050','ETF','etf','twse'),('8200','pending','stock','tpex');
       INSERT INTO company_capital VALUES('0050','2026-11-02','twse',100);
       INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-11-03',true,'test');`)
	f.sql(t, `INSERT INTO watchlists(symbol,user_id) VALUES ('8102',$1),('8105',$1)`, f.uid)
	if api("/instruments/0050?date=2026-11-09")["capital_tier"] != nil || api("/instruments/8102?date=2026-11-01")["paid_capital"] != nil {
		t.Fatal("unexpected capital")
	}
	if api("/instruments/8102?date=2026-11-09")["capital_tier"] != "large" {
		t.Fatal("capital change")
	}
	page := api("/instruments?date=2026-11-03&capital_tier=medium&capital_tier=mid_small&capital_order=desc&watch=true&page_size=1&page=2")
	if page["total"] != float64(2) || page["items"].([]any)[0].(map[string]any)["symbol"] != "8102" {
		t.Fatal(page)
	}
	d := research.DefaultScreen()
	d.Symbols = []string{"8102", "8108", "0050", "8200"}
	d.IncludeETF = true
	d.SortCapital = true
	d.CapitalTiers = []string{"mid_small"}
	code, run := otpHTTP(t, f.client, f.srv.URL, "POST", "/screening-runs", map[string]any{"definition": d, "date": "2026-11-03"})
	if code != 202 {
		t.Fatal(code, run)
	}
	rid, jid := int64(run["id"].(float64)), int64(run["job_id"].(float64))
	f.sql(t, `UPDATE company_capital SET amount=8000000000 WHERE symbol='8102'`)
	f.sql(t, `UPDATE jobs SET state='running' WHERE id=$1`, jid)
	if err := (research.ScreenWorker{S: f.app.S}).Step(ctx, jid, rid); err != nil {
		t.Fatal(err)
	}
	result := api(fmt.Sprintf("/screening-runs/%d/results?sort=paid_capital", rid))
	if result["total"] != float64(1) {
		t.Fatal(result)
	}
	row := result["items"].([]any)[0].(map[string]any)
	if row["capital_tier"] != "mid_small" || row["sort_value"] != float64(1000000001) {
		t.Fatal(row)
	}
}
