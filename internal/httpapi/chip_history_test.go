package httpapi

import "testing"

func TestBrokerBranchCountsHistory(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','測試','twse','stock');
	INSERT INTO prices(symbol,date,volume,amount,market,source,revision)
	SELECT '2330',d,10000,100000,'twse','test',1 FROM generate_series('2026-11-16'::date,'2026-11-20','1 day') d;
	INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('2330','2026-11-16',18,2),('2330','2026-11-17',2,3);
	INSERT INTO broker_branch_daily SELECT '2330','2026-11-16',i::text,'分點',1,0,2 FROM generate_series(1,16) i;
	INSERT INTO broker_branch_daily VALUES('2330','2026-11-16','S','賣方',0,16,2),('2330','2026-11-16','T','平手',5,5,2);
	INSERT INTO broker_branch_archives(symbol,date,revision,payload_gzip,sha256,totals,row_count)
	VALUES('2330','2026-11-17',3,'','fixture','[["A","買賣",500,100],["B","賣",0,400]]',2);
	INSERT INTO broker_branch_supplements(symbol,date,url,volume,amount,ticks,totals,levels,revision)
	VALUES('2330','2026-11-18','fixture',2,200,'[]','[{"id":"A","name":"分點A","buy":2,"sell":0},{"id":"B","name":"分點B","buy":0,"sell":1},{"id":"C","name":"分點C","buy":0,"sell":1}]','[]',4);
	UPDATE prices SET volume=0,amount=0,source='finmind' WHERE date='2026-11-19';
	INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','2330','2026-11-19','[{"stock_id":"2330","date":"2026-11-19","Trading_Volume":0,"Trading_money":0,"Trading_turnover":0}]',1);`)
	get := func(mode string) map[string]any {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/history?end=2026-11-20&"+mode, nil)
		if code != 200 {
			t.Fatal(mode, code, data)
		}
		return data
	}
	check := func(data map[string]any, index int, buyers, sellers int) {
		t.Helper()
		item := data["items"].([]any)[index].(map[string]any)
		counts, present := item["broker_branch_counts"]
		if !present {
			t.Fatal("missing API field", item["date"])
		}
		if buyers < 0 {
			if counts != nil {
				t.Fatal("expected missing day", item)
			}
			return
		}
		c, ok := counts.(map[string]any)
		if !ok || c["buyers"] != float64(buyers) || c["sellers"] != float64(sellers) || c["difference"] != float64(buyers-sellers) {
			t.Fatal(item["date"], counts)
		}
	}
	const daily = "algorithm=daily"
	const interval = "algorithm=interval&broker_rounding=daily_lots"
	for _, mode := range []string{daily, interval, "algorithm=interval&broker_rounding=exact"} {
		data := get(mode)
		check(data, 0, 17, 2)
		check(data, 1, 1, 2)
		check(data, 2, 1, 2)
		check(data, 3, 0, 0)
		check(data, 4, -1, -1)
	}
	before := get(daily)["data_version"]
	f.sql(t, `DELETE FROM raw_data WHERE symbol='2330' AND date='2026-11-19';
	INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('2330','2026-11-18',1,5),('2330','2026-11-20',1,6);
	INSERT INTO broker_branch_daily VALUES('2330','2026-11-18','T','平手',1,1,5),('2330','2026-11-20','T','平手',2,2,6)`)
	for _, mode := range []string{daily, interval} {
		after := get(mode)
		check(after, 2, 1, 1)
		check(after, 3, -1, -1)
		check(after, 4, 1, 1)
		if mode == daily && after["data_version"] == before {
			t.Fatal("unchanged fingerprint")
		}
	}
}

func TestChipHistoryAPI(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('2330','測試普通股','twse','stock','2000-01-01'),('0050','測試ETF','twse','etf','2000-01-01'),('9999','新掛牌','twse','stock','2026-10-19');
	INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-09-01'::date,'2026-10-22','1 day')d WHERE extract(isodow from d)<6;
	INSERT INTO prices(symbol,date,volume,amount,market,source,revision) SELECT '2330',date,100000,1000000,'twse','test',1 FROM calendar;
	INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT '2330',date,100,2100,1100,100,'test',2 FROM calendar;
	INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) SELECT '2330',date,0,0,15,'test',2 FROM calendar;
	INSERT INTO shares(symbol,date,issued,source,revision) VALUES('2330','2026-09-01',1000000,'test',3),('2330','2026-10-21',2000000,'test',4);
	INSERT INTO prices(symbol,date,volume,market,source,revision) SELECT '0050',date,100000,'twse','test',1 FROM calendar;
	INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,source,revision) SELECT '0050',date,100,100,100,100,'test',2 FROM calendar;
	INSERT INTO prices(symbol,date,volume,market,source,revision) VALUES('9999','2026-10-19',100000,'twse','test',1);`)
	get := func(symbol, end string) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/"+symbol+"/history?end="+end, nil)
		if status != 200 {
			t.Fatal(status, out)
		}
		return out
	}
	last := func(out map[string]any, participant string, n int) map[string]any {
		t.Helper()
		items := out["items"].([]any)
		p := items[len(items)-1].(map[string]any)
		return p[participant].([]any)[n].(map[string]any)
	}
	out := get("2330", "2026-10-20")
	if last(out, "trust", 1)["ratio"] != .005 || last(out, "foreign", 3)["net_shares"] != float64(-40000) || last(out, "broker", 3)["ratio"] != float64(0) {
		t.Fatal(out)
	}
	_, old := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330?date=2026-10-20", nil)
	if old["trust_ratio"] != last(out, "trust", 1)["ratio"] {
		t.Fatal("single-date API parity")
	}
	if last(get("2330", "2026-10-21"), "trust", 1)["ratio"] != .0025 {
		t.Fatal("historical shares")
	}
	if last(get("0050", "2026-10-20"), "foreign", 3)["status"] != "not_applicable" {
		t.Fatal("ETF")
	}
	if last(get("9999", "2026-10-19"), "trust", 1)["status"] != "new_listing" {
		t.Fatal("listing evidence")
	}
	version := out["data_version"]
	f.sql(t, `DELETE FROM institutional WHERE symbol='2330' AND date='2026-10-19';DELETE FROM broker_daily WHERE symbol='2330' AND date='2026-10-19';
	UPDATE prices SET volume=0,amount=0,source='finmind' WHERE symbol='2330' AND date='2026-10-19';
	INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','prices','2330','2026-10-19','[{"stock_id":"2330","date":"2026-10-19","Trading_Volume":0,"Trading_money":0,"Trading_turnover":0}]',1);`)
	out = get("2330", "2026-10-20")
	if out["data_version"] == version || last(out, "trust", 1)["net_shares"] != nil || last(out, "trust", 0)["net_shares"] == nil || last(out, "broker", 1)["ratio"] != float64(0) {
		t.Fatal("revision/gap/zero evidence", out)
	}
	version = out["data_version"]
	f.sql(t, `DELETE FROM raw_data WHERE symbol='2330' AND date='2026-10-19'`)
	out = get("2330", "2026-10-20")
	if out["data_version"] == version || last(out, "broker", 1)["net_shares"] != nil {
		t.Fatal("evidence withdrawal was cached")
	}
	if status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "GET", "/indicators/2330/history?end=2026-10-20", nil); status != 401 {
		t.Fatal("authentication", status)
	}
	if status, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/2330/history?end=invalid", nil); status != 400 {
		t.Fatal("date validation", status)
	}
	if status, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/indicators/unknown/history?end=2026-10-20", nil); status != 404 {
		t.Fatal("symbol validation", status)
	}
	if f.count(t, `SELECT count(*) FROM jobs`) != 0 {
		t.Fatal("read endpoint started work")
	}
}
