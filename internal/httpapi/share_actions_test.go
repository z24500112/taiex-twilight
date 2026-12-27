package httpapi

import "testing"

func TestShareActionChecksAreForAdministrators(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('8101','華冠','twse','stock'),('9999','測試','tpex','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockPriceLimit','8101','2026-12-24','0','{}',1),('TaiwanStockPriceLimit','9999','2026-12-24','0','{}',1);
		INSERT INTO share_action_scans(symbol,through,version) VALUES('8101','2026-12-24',1);
		INSERT INTO share_action_checks(symbol,date,status,previous_date,close,reference,counted,issued_before,issued_after,reason) VALUES
		 ('8101','2024-11-19','recorded','2024-08-21',1.9,9.5,'2024-09-13',72831078,14566216,'Making up losses'),
		 ('9999','2024-05-20','review','2024-05-01',10,15,'2024-05-10',2000,1000,'')`)
	read := func() (rows []any, body map[string]any) {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/admin/share-actions", nil)
		if status != 200 {
			t.Fatalf("%d %v", status, body)
		}
		return body["items"].([]any), body
	}
	rows, body := read()
	if len(rows) != 2 || body["stocks"] != 2.0 || body["looked"] != 1.0 || body["through"] != "2026-12-24" {
		t.Fatalf("%v", body)
	}
	// What has to be looked into comes first.
	first, second := rows[0].(map[string]any), rows[1].(map[string]any)
	if first["symbol"] != "9999" || first["status"] != "review" || second["symbol"] != "8101" || second["reason"] != "彌補虧損" || second["name"] != "華冠" {
		t.Errorf("%v", rows)
	}
	decide := func(path string, want int) {
		t.Helper()
		if status, out := otpHTTP(t, f.client, f.srv.URL, "POST", "/admin/share-actions/"+path, map[string]any{}); status != want {
			t.Errorf("%s: %d %v", path, status, out)
		}
	}
	decide("9999/2024-05-20/dismiss", 200)
	decide("9999/2024-05-20/dismiss", 409)
	if rows, _ := read(); rows[1].(map[string]any)["status"] != "dismissed" || rows[1].(map[string]any)["resolved_by"] == nil {
		t.Errorf("%v", rows)
	}
	decide("9999/2024-05-20/reopen", 200)
	// One that was recorded is in the prices already.
	decide("8101/2024-11-19/dismiss", 409)
	decide("8101/2024-11-19/delete", 404)
	f.sql(t, `UPDATE users SET role='member'`)
	for method, path := range map[string]string{"GET": "/admin/share-actions", "POST": "/admin/share-actions/9999/2024-05-20/dismiss"} {
		if status, _ := otpHTTP(t, f.client, f.srv.URL, method, path, nil); status != 403 {
			t.Errorf("a member: %s %d", method, status)
		}
	}
}
