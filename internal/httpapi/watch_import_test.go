package httpapi

import (
	"context"
	"strings"
	"testing"
)

func TestWatchPasteParsingAndMatching(t *testing.T) {
	catalog := []watchCandidate{{Symbol: "0050", Name: "元大台灣50", Market: "twse", Kind: "etf"}, {Symbol: "2330", Name: "台積電", Market: "twse", Watched: true}, {Symbol: "3014", Name: "同名"}, {Symbol: "6014", Name: "同名", Delisted: true}, {Symbol: "00631L", Name: "元大台灣50正2"}}
	tests := []struct {
		text string
		want []string
	}{
		{"股票代碼\t股票名稱\n0050\t元大台灣50\n2330\t台積電", []string{"matched", "existing"}},
		{"0050\n0050\n50\n同名\n台積\n００６３１Ｌ", []string{"matched", "duplicate", "confirm", "ambiguous", "confirm", "matched"}},
		{"0050\t台積電", []string{"confirm"}},
		{"0050,2330，00631L", []string{"matched", "existing", "matched"}},
		{"股票名稱\n元大台灣50\n台積電", []string{"matched", "existing"}},
	}
	for _, test := range tests {
		rows, c, n, needs, e := parseWatchPaste(watchImportRequest{Text: test.text})
		if e != nil || needs {
			t.Fatal(e, needs)
		}
		out := matchWatchRows(rows, c, n, catalog)
		if len(out) != len(test.want) {
			t.Fatalf("%q got %d", test.text, len(out))
		}
		for i, want := range test.want {
			if out[i].Status != want {
				t.Fatalf("%q row%d got %+v want %s", test.text, i, out[i], want)
			}
		}
	}
	if _, _, _, needs, e := parseWatchPaste(watchImportRequest{Text: "股票代碼\t股票名稱\t收盤\n0050\t元大台灣50\t100"}); e != nil || !needs {
		t.Fatal("extra columns require explicit mapping", e)
	}
	for _, text := range []string{" ", strings.Repeat("x", watchImportBytes+1), strings.Repeat("0050\n", 1001)} {
		if _, _, _, _, e := parseWatchPaste(watchImportRequest{Text: text}); e == nil {
			t.Fatal("accepted invalid/oversized paste")
		}
	}
}
func TestWatchImportOwnListAndReplay(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('0050','元大台灣50','twse','etf'),('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO users(username,password_hash,display_name,status,role) VALUES('another','unused','another','active','member')`)
	f.sql(t, `INSERT INTO watchlists(user_id,symbol) SELECT id,'2330' FROM users WHERE username='another'`)
	status, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import/preview", map[string]any{"text": "0050\n2330"})
	if status != 200 || len(out["items"].([]any)) != 2 {
		t.Fatal(status, out)
	}
	// Preview must be read-only, even for another member's existing symbol.
	if f.count(t, `SELECT count(*) FROM watchlists WHERE user_id=$1`, f.uid) != 0 {
		t.Fatal("preview mutated list")
	}
	for i := 0; i < 2; i++ {
		status, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import", map[string]any{"symbols": []string{"0050", "2330", "0050"}})
		if status != 200 || int(out["added"].(float64)) != 2*(1-i) {
			t.Fatal(status, out)
		}
	}
	if f.count(t, `SELECT count(*) FROM watchlists WHERE user_id=$1`, f.uid) != 2 || f.count(t, `SELECT count(*) FROM watchlists WHERE user_id<>$1`, f.uid) != 1 {
		t.Fatal("owner isolation/dedupe failed")
	}
	var jobs int
	if e := f.app.S.DB.QueryRow(ctx, `SELECT count(*) FROM jobs`).Scan(&jobs); e != nil || jobs != 0 {
		t.Fatal("watch import started downloads", e)
	}
	status, _ = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import", map[string]any{"symbols": []string{"0050", "MISSING"}})
	if status != 409 {
		t.Fatal("invalid symbol not revalidated", status)
	}
	for _, route := range []string{"/jobs", "/jobs/schedules", "/watchlists", "/stock-data/2330/TaiwanStockPrice"} {
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", route, nil)
		if status != 200 {
			t.Fatal(route, status, body)
		}
	}
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	status, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import/preview", map[string]any{"text": "0050"})
	if status != 200 {
		t.Fatal("member preview", status, out)
	}
	status, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/jobs", nil)
	if status != 200 || out["pipelines"] != nil {
		t.Fatal("member workflow leaked", status, out)
	}
	anon := newOTPTestClient()
	status, _ = otpHTTP(t, anon, f.srv.URL, "POST", "/watchlists/import/preview", map[string]any{"text": "0050"})
	if status != 401 {
		t.Fatal("anonymous import", status)
	}
}

func TestCoreRevisionDisplayAndWatchTradingStatus(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at) VALUES('TaiwanStockPrice','2330','2026-11-09','old','{"close":100}',1,now()-interval '1 hour')`)
	f.sql(t, `INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','2330','2026-11-09','[{"close":101}]',2)`)
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/2330/TaiwanStockPrice?start=2026-11-09&end=2026-11-09", nil)
	if status != 200 || out["total"] != float64(1) || out["items"].([]any)[0].(map[string]any)["close"] != float64(101) {
		t.Fatal("stale extended record selected", status, out)
	}
	f.sql(t, `UPDATE dataset_records SET payload='{"close":102}',revision=3,fetched_at=now()+interval '1 minute'`)
	status, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/2330/TaiwanStockPrice?start=2026-11-09&end=2026-11-09", nil)
	if status != 200 || out["items"].([]any)[0].(map[string]any)["close"] != float64(102) {
		t.Fatal("newer extended record lost", status, out)
	}
	f.sql(t, `INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,reason) VALUES('2330','suspension',CURRENT_DATE-1,CURRENT_DATE,'test','suspension','fixture')`)
	status, out = otpHTTP(t, f.client, f.srv.URL, "POST", "/watchlists/import/preview", map[string]any{"text": "2330"})
	if status != 200 || out["items"].([]any)[0].(map[string]any)["match"].(map[string]any)["trading_status"] != "suspended" {
		t.Fatal("suspension not shown", status, out)
	}
}
