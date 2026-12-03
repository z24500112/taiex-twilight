package httpapi

import "testing"

func TestStockDataFullRangeSummary(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `UPDATE users SET role='member' WHERE id=$1`, f.uid)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','測試','twse','stock'),('0050','測試基金','twse','etf');
 INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2026-01-01'::date,'2026-11-10','1 day')d WHERE extract(isodow from d)<6;
 INSERT INTO institutional(symbol,date,foreign_buy,foreign_sell,trust_buy,trust_sell,dealer_buy,dealer_sell,source,revision) SELECT '2330',date,12000,2000,1000,3000,700,700,'test',2 FROM calendar;
 UPDATE institutional SET dealer_buy=NULL,dealer_sell=NULL WHERE date='2026-11-09';
 INSERT INTO raw_data(source,dataset,symbol,date,payload,revision) VALUES('finmind','institutions','2330','2026-11-10','[{"name":"Foreign_Investor","buy":999999,"sell":0}]',10);
 INSERT INTO broker_daily(symbol,date,top_buy,top_sell,top_k,source,revision) VALUES('2330','2026-11-10',1000,2000,15,'test',5);
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
 SELECT 'TaiwanStockPER','2330',date,'per',jsonb_build_object('date',date,'stock_id','2330','PER',20,'PBR',3,'dividend_yield',2),1 FROM calendar;
 INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
 ('TaiwanStockIndustryChain','2330','2026-10-01','industry','{"industry":"半導體","sub_industry":"晶圓製造"}',1),
 ('TaiwanStockIndustryChain','2330','2026-11-11','industry','{"industry":"不應讀取未來分類"}',2),
 ('TaiwanStockTradingDailyReport','2330','2026-11-09','a1','{"securities_trader_id":"Ab01","securities_trader":"測試分點甲","price":100,"buy":10000,"sell":0}',1),
 ('TaiwanStockTradingDailyReport','2330','2026-11-10','a1','{"securities_trader_id":"Ab01","securities_trader":"測試分點甲","price":101,"buy":1000,"sell":2000}',2),
 ('TaiwanStockTradingDailyReport','2330','2026-11-10','a2','{"securities_trader_id":"Ab01","securities_trader":"測試分點甲","price":102,"buy":2000,"sell":1000}',2),
 ('TaiwanStockTradingDailyReport','2330','2026-11-10','b1','{"securities_trader_id":"bB02","securities_trader":"測試分點乙","price":102,"buy":0,"sell":15000}',2),
 ('TaiwanStockTotalReturnIndex','TAIEX','2026-11-10','i','{"stock_id":"TAIEX","price":50000}',2),
 ('TaiwanStockTotalReturnIndex','TPEx','2026-11-10','i','{"stock_id":"TPEx","price":300}',2);`)
	get := func(symbol, dataset, query string) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/"+symbol+"/"+dataset+"?start=2026-01-01&end=2026-11-10"+query, nil)
		if status != 200 {
			t.Fatal(status, out)
		}
		return out
	}
	out := get("2330", "TaiwanStockInstitutionalInvestorsBuySell", "&view=summary&page_size=1")
	rows := out["series"].([]any)
	last := rows[len(rows)-1].(map[string]any)
	if len(rows) <= 100 || last["foreign"] != float64(10) || last["trust"] != float64(-2) || last["dealer"] != float64(0) || last["total"] != float64(8) {
		t.Fatal("canonical shares/lots, zero, no raw double-count", last)
	}
	if rows[len(rows)-2].(map[string]any)["total"] != nil || out["missing_days"] != float64(1) {
		t.Fatal("missing dealer must not become zero", out)
	}
	if out["selected"].(map[string]any)["date"] != "2026-11-10" {
		t.Fatal("date selection")
	}
	_, weekend := otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/2330/TaiwanStockInstitutionalInvestorsBuySell?start=2026-11-01&end=2026-11-08&view=summary", nil)
	if weekend["selected"] != nil {
		t.Fatal("silently substituted older day", weekend)
	}
	out = get("2330", "TaiwanStockPER", "&view=summary&page_size=1")
	if len(out["items"].([]any)) != len(rows) || out["complete_range"] != true {
		t.Fatal("summary limited by detail page")
	}
	raw := get("2330", "TaiwanStockPER", "&page_size=1")
	if len(raw["items"].([]any)) != 1 || raw["total"] != out["total"] {
		t.Fatal("detail compatibility")
	}
	out = get("2330", "TaiwanStockBrokerDailyConcentration", "&view=summary")
	if out["items"].([]any)[0].(map[string]any)["net_lots"] != float64(-1) {
		t.Fatal("broker canonical", out)
	}
	out = get("2330", "TaiwanStockTradingDailyReport", "&view=summary&broker=Ab01")
	ranks := out["ranking"].([]any)
	series := out["items"].([]any)
	if len(ranks) != 2 || ranks[0].(map[string]any)["id"] != "Ab01" || ranks[0].(map[string]any)["net"] != float64(10000) || series[1].(map[string]any)["net_lots"] != float64(0) {
		t.Fatal("branch range/rank/levels", out)
	}
	out = get("2330", "TaiwanStockIndustryChain", "&view=summary")
	if len(out["items"].([]any)) != 1 || out["items"].([]any)[0].(map[string]any)["industry"] != "半導體" {
		t.Fatal("master as-of snapshot", out)
	}
	_, out = otpHTTP(t, f.client, f.srv.URL, "GET", "/stock-data/2330/TaiwanStockIndustryChain?start=2026-11-10&end=2026-11-10&view=summary", nil)
	if len(out["items"].([]any)) != 1 {
		t.Fatal("master discarded older current snapshot", out)
	}
	out = get("2330", "TaiwanStockTotalReturnIndex", "&view=summary")
	if out["scope"] != "market" || len(out["items"].([]any)) != 2 {
		t.Fatal("market scope", out)
	}
	out = get("0050", "TaiwanStockFinancialStatements", "&view=summary")
	if out["status"] != "not_applicable" {
		t.Fatal("ETF company reports", out)
	}
	if f.count(t, `SELECT count(*) FROM jobs`) != 0 {
		t.Fatal("member read created download")
	}
	status, _ := otpHTTP(t, newOTPTestClient(), f.srv.URL, "GET", "/stock-data/2330/TaiwanStockPER?view=summary", nil)
	if status != 401 {
		t.Fatal("summary authentication", status)
	}
}
