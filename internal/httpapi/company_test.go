package httpapi

import (
	"context"
	"os"
	"testing"
)

// The stock page's 公司基本資料 and 估值: the profile, the report of the
// chart's date from what was public then, and nothing for a fund. The figures
// are made up.
func TestCompany(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	companyFixture(t, f)
	get := func(path string, want int) map[string]any {
		t.Helper()
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != want {
			t.Fatal(path, status, out)
		}
		return out
	}
	out := get("/instruments/9999/company?date=2026-12-21", 200)
	profile, report := out["profile"].(map[string]any), out["report"].(map[string]any)
	if profile["name"] != "示範甲股份有限公司" || profile["founded_on"] != "1990-02-03" || profile["business"] != "示範業務" || profile["details"].(map[string]any)["chairman"] != "示範人" || out["note"] != companyNote {
		t.Fatal(profile)
	}
	if chains := out["chains"].([]any); len(chains) != 2 || chains[1] != "示範鏈：示範類" {
		t.Fatal(chains)
	}
	forward := report["forward"].(map[string]any)
	// 2026's rest, 4.4-3, and three quarters of 2027.
	if eps := forward["consensus"].(float64); forward["source"] != "site" || eps < 5.149 || eps > 5.151 {
		t.Fatal(forward)
	}
	if surveys := report["surveys"].([]any); len(surveys) != 2 || surveys[0].(map[string]any)["date"] != "2026-12-21" {
		t.Fatal(surveys)
	}
	earnings := report["earnings"].(map[string]any)
	if earnings["eps"] != 4.0 || earnings["through"] != "2026-09-30" || report["close"] != 50.0 || report["price_date"] != "2026-12-21" || report["range"] == nil {
		t.Fatal(earnings, report["range"])
	}
	// An earlier date knows neither the later report nor the surveys.
	report = get("/instruments/9999/company?date=2026-11-13", 200)["report"].(map[string]any)
	if report["earnings"].(map[string]any)["through"] != "2026-06-30" || len(report["surveys"].([]any)) != 0 || report["forward"].(map[string]any)["consensus"] != nil {
		t.Fatal(report["earnings"], report["surveys"], report["forward"])
	}
	if fund := get("/instruments/0099/company?date=2026-12-21", 200); fund["applicable"] != false || fund["report"] != nil || fund["profile"] != nil {
		t.Fatal(fund)
	}
	get("/instruments/8888/company", 404)
	get("/instruments/9999/company?date=x", 400)
}

// companyFixture is 示範甲, a made-up company with three years of reports, and
// a fund.
func companyFixture(t *testing.T, f *recoveryFixture) {
	t.Helper()
	if _, err := f.app.S.DB.Exec(context.Background(), `
	INSERT INTO instruments(symbol,name,market,kind,listed_on,industry) VALUES('9999','示範甲','twse','stock','2000-01-01','電子零組件業'),('0099','示範基金','twse','etf','2000-01-01','');
	INSERT INTO company_profiles(symbol,market,data_date,name,founded_on,listed_on,par_value,issued_shares,details,business)
	 VALUES('9999','twse','2026-12-21','示範甲股份有限公司','1990-02-03','2000-01-01','新台幣 10.0000元',100000000,'{"chairman":"示範人"}','示範業務');
	INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,change,market,source,revision)
	 SELECT '9999',d,50,51,49,50,1000000,50000000,0,'twse','test',1 FROM generate_series('2024-01-01'::date,'2026-12-21','1 day') d WHERE extract(isodow FROM d)<6;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockPER','9999',date,'r',jsonb_build_object('PER',12.5,'PBR',2,'dividend_yield',3),1 FROM prices WHERE symbol='9999';
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockFinancialStatements','9999',q,t,jsonb_build_object('type',t,'value',v),1
	 FROM (SELECT (date_trunc('month',g)+interval '1 month -1 day')::date q FROM generate_series('2023-03-01'::date,'2026-09-01','3 months') g) x,
	  (VALUES('EPS',1.0),('Revenue',500000000),('GrossProfit',200000000),('OperatingIncome',125000000),('PreTaxIncome',125000000),('TAX',25000000),('IncomeAfterTaxes',100000000)) y(t,v);
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	 SELECT 'TaiwanStockMonthRevenue','9999',(g+interval '1 month')::date,'r',
	  jsonb_build_object('revenue',500000000/3.0,'revenue_year',extract(year FROM g)::int,'revenue_month',extract(month FROM g)::int),1
	 FROM generate_series('2023-01-01'::date,'2026-11-01','1 month') g;
	INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
	 ('TaiwanStockIndustryChain','9999','2026-12-13','a','{"industry":"舊鏈","sub_industry":"舊類"}',1),
	 ('TaiwanStockIndustryChain','9999','2026-12-20','a','{"industry":"示範鏈","sub_industry":"示範類"}',1),('TaiwanStockIndustryChain','9999','2026-12-20','b','{"industry":"示範鏈","sub_industry":""}',1);
	INSERT INTO consensus_estimates(news_id,symbol,published_at,kind,analysts,target,detail) VALUES
	 (5,'9999','2026-12-01 23:30+08','eps',6,70,'{"eps":[{"year":2026,"median":4.4},{"year":2027,"median":5}]}'),
	 (6,'9999','2026-12-21 00:10+08','target',6,72,'{"target_prior":70}')`); err != nil {
		t.Fatal(err)
	}
}
