package httpapi

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
)

func TestArchivedBranchDetailsAndSummary(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market) VALUES('2330','測試','twse');
 INSERT INTO broker_branch_days(symbol,date,row_count,revision) VALUES('2330','2026-11-09',1,1),('2330','2026-11-10',3,2);
 INSERT INTO broker_branch_daily(symbol,date,branch_id,name,buy,sell,revision) VALUES('2330','2026-11-09','A','甲',10000,0,1);
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','TaiwanStockTradingDailyReport','2330','2026-11-09','[{"stock_id":"2330","date":"2026-11-09","securities_trader_id":"A","securities_trader":"甲","price":100,"buy":10000,"sell":0}]',1);
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockTradingDailyReport','2330','2026-11-09','0','{"stock_id":"2330","date":"2026-11-09","securities_trader_id":"A","securities_trader":"甲","price":100,"buy":10000,"sell":0}',1);`)
	raw := []map[string]any{
		{"date": "2026-11-10", "stock_id": "2330", "securities_trader_id": "A", "securities_trader": "甲", "price": 101, "buy": 1000, "sell": 2000},
		{"date": "2026-11-10", "stock_id": "2330", "securities_trader_id": "A", "securities_trader": "甲", "price": 102, "buy": 2000, "sell": 1000},
		{"date": "2026-11-10", "stock_id": "2330", "securities_trader_id": "a", "securities_trader": "乙", "price": 102, "buy": 0, "sell": 15000},
	}
	b, _ := json.Marshal(raw)
	h := sha256.Sum256(b)
	var z bytes.Buffer
	zw := gzip.NewWriter(&z)
	zw.Write(b)
	zw.Close()
	f.sql(t, `INSERT INTO broker_branch_archives(symbol,date,revision,payload_gzip,sha256,totals,row_count) VALUES('2330','2026-11-10',2,$1,$2,'[["A","甲",3000,3000,2],["a","乙",0,15000,1]]',3)`, z.Bytes(), hex.EncodeToString(h[:]))
	get := func(query string) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/2330/TaiwanStockTradingDailyReport?start=2026-11-09&end=2026-11-10"+query, nil)
		if status != 200 {
			t.Fatal(status, out)
		}
		return out
	}
	out := get("&page_size=2&page=2")
	items := out["items"].([]any)
	if out["total"] != 4. || len(items) != 2 || items[0].(map[string]any)["securities_trader_id"] != "a" || items[1].(map[string]any)["_date"] != "2026-11-09" {
		t.Fatal("mixed archive/legacy pagination", out)
	}
	out = get("&broker=A&page_size=2&page=1")
	if out["total"] != 3. || out["items"].([]any)[1].(map[string]any)["price"] != 102. {
		t.Fatal("original price levels missing", out)
	}
	out = get("&view=summary&broker=A")
	ranks := out["ranking"].([]any)
	series := out["items"].([]any)
	if out["total"] != 3. || len(ranks) != 2 || ranks[0].(map[string]any)["net"] != 10000. || series[1].(map[string]any)["net_lots"] != 0. {
		t.Fatal("mixed full-range ranking", out)
	}
	f.sql(t, `UPDATE broker_branch_archives SET sha256='corrupt'`)
	status, _ := otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/2330/TaiwanStockTradingDailyReport?start=2026-11-10&end=2026-11-10", nil)
	if status != 500 {
		t.Fatal("checksum corruption accepted", status)
	}
}

func TestSupplementalBranchTotalsDoNotInventPriceRows(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('00780B','基金','tpex','etf');
 INSERT INTO broker_branch_supplements(symbol,date,url,volume,amount,ticks,totals,levels,revision) VALUES
 ('00780B','2023-01-31','test',1000,35000,'[]','[{"id":"A","name":"甲","buy":1000,"sell":1000}]','[]',91),
 ('00780B','2023-01-30','test',1000,35000,'[]','[{"id":"A","name":"甲","buy":1000,"sell":1000}]','[{"date":"2023-01-30","stock_id":"00780B","securities_trader_id":"A","price":35,"buy":1000,"sell":1000}]',90)`)
	path := "/stock-data/00780B/TaiwanStockTradingDailyReport?start=2023-01-30&end=2023-01-31&broker=A"
	status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
	if status != 200 || out["status"] != "partial" || out["total"] != 1. || out["complete_range"] != false {
		t.Fatal(status, out)
	}
	row := out["items"].([]any)[0].(map[string]any)
	if row["_source"] == "FinMind" || row["date"] != "2023-01-30" {
		t.Fatal(row)
	}
	status, out = otpHTTP(t, f.client, f.srv.URL, "GET", path+"&view=summary", nil)
	if status != 200 || out["status"] != "available" || len(out["items"].([]any)) != 2 {
		t.Fatal(status, out)
	}
}
