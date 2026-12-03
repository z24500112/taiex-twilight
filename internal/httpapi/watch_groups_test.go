package httpapi

import (
	"fmt"
	"testing"
)

func TestWatchGroupUnionIsolationAndDeletePreservesStocks(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market) VALUES('0050','test','twse'),('2330','test','twse');INSERT INTO users(username,password_hash,status,role) VALUES('other','unused','active','member')`)
	var ids []int64
	for _, name := range []string{"長期", "短期"} {
		code, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlist-groups", map[string]any{"name": name})
		if code != 200 {
			t.Fatal(code, out)
		}
		ids = append(ids, int64(out["id"].(float64)))
	}
	code, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import", map[string]any{"symbols": []string{"0050", "2330"}, "group_ids": ids})
	if code != 200 || out["added"] != float64(2) {
		t.Fatal(code, out)
	}
	if f.count(t, "SELECT count(*) FROM watchlists WHERE user_id=$1", f.uid) != 2 || f.count(t, "SELECT count(*) FROM watchlist_group_members WHERE user_id=$1", f.uid) != 4 {
		t.Fatal("union duplicate")
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "DELETE", "/watchlist-groups/members/2330", map[string]any{"group_ids": ids[:1]})
	if code != 200 || f.count(t, "SELECT count(*) FROM watchlists WHERE symbol='2330' AND user_id=$1", f.uid) != 1 {
		t.Fatal("group unlink lost union", code, out)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import/preview", map[string]any{"text": "2330", "group_ids": ids[:1]})
	if code != 200 || out["items"].([]any)[0].(map[string]any)["status"] != "matched" {
		t.Fatal("preview global not scoped", code, out)
	}
	for _, id := range ids {
		code, out = otpHTTP(t, f.client, f.srv.URL, "DELETE", fmt.Sprintf("/watchlist-groups/%d", id), nil)
		if code != 200 {
			t.Fatal(code, out)
		}
	}
	if f.count(t, `SELECT count(*) FROM watchlist_group_members m JOIN watchlist_groups g ON m.group_id=g.id WHERE m.user_id=$1 AND g.is_default`, f.uid) != 2 {
		t.Fatal("deleting group lost orphan stocks")
	}
	foreign := f.count(t, "SELECT id FROM watchlist_groups WHERE user_id<>$1 LIMIT 1", f.uid)
	code, _ = otpHTTP(t, f.client, f.srv.URL, "PUT", "/watchlist-groups/members/2330", map[string]any{"group_ids": []int{foreign}})
	if code != 400 {
		t.Fatal("foreign member group accepted", code)
	}
	code, _ = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import", map[string]any{"symbols": []string{"2330"}, "group_ids": []int{}})
	if code != 400 {
		t.Fatal("explicit empty group accepted")
	}
}
func TestOwnershipAndHoldersAPIsKeepPreciseUnits(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('3324','雙鴻','tpex','stock');INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-11-10',true,'test');INSERT INTO shares(symbol,date,issued,source,revision) VALUES('3324','2026-11-09',93661403,'test',1);
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockShareholding','3324','2026-11-10','x','{"ForeignInvestmentShares":37934762,"ForeignInvestmentSharesRatio":40.75,"NumberOfSharesIssued":93076837}',1),('TaiwanStockMarginPurchaseShortSale','3324','2026-11-10','x','{"MarginPurchaseTodayBalance":4700,"ShortSaleTodayBalance":37}',1);`)
	code, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/3324/ownership?start=2026-11-10&end=2026-11-10", nil)
	if code != 200 {
		t.Fatal(code, out)
	}
	p := out["items"].([]any)[0].(map[string]any)
	if p["foreign"] != 37934.762 || p["margin"] != float64(4700) {
		t.Fatal("units", p)
	}
	code, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/3324/holders?end=2026-11-10", nil)
	if code != 200 || len(out["items"].([]any)) != 0 {
		t.Fatal(code, out)
	}
	if f.count(t, "SELECT count(*) FROM jobs") != 0 {
		t.Fatal("research lookup downloaded data")
	}
}
