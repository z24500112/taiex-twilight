package httpapi

import "testing"

func TestPineFinancialPeriodsUseContiguousDisclosedStatements(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('7777','六月結算','tpex','stock');
		WITH dates AS (SELECT (d-interval '1 day')::date AS ending,row_number() OVER(ORDER BY d)::int AS q
		FROM generate_series(date '2019-10-01',date '2021-01-01',interval '3 months') d)
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,'7777',ending,metric,jsonb_build_object('type',metric,'value',q*factor),1
		FROM dates CROSS JOIN (VALUES ('TaiwanStockFinancialStatements','Revenue',10),
		  ('TaiwanStockFinancialStatements','PreTaxIncome',-1),('TaiwanStockFinancialStatements','EPS',1),
		  ('TaiwanStockBalanceSheet','TotalAssets',100)) AS m(dataset,metric,factor)
		WHERE NOT (q=2 AND metric='PreTaxIncome');
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,date+interval '20 days',date+interval '21 days','https://mops.twse.com.tw/',
		  '{"period_months":3,"fiscal_year_end_month":6}',revision FROM dataset_records WHERE symbol='7777';
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		SELECT DISTINCT symbol,date+1,10,10,100,'tpex','fixture',1 FROM dataset_records WHERE symbol='7777'`)
	check := func(field, period, cutoff string, expected ...float64) {
		t.Helper()
		code, res := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TPEX:7777?function=financial&field="+field+"&period="+period+"&end="+cutoff, nil)
		if code != 200 {
			t.Fatalf("%s %s status %d: %v", field, period, code, res)
		}
		items := res["items"].([]any)
		if len(items) != len(expected) {
			t.Fatalf("%s %s %s: %v", field, period, cutoff, items)
		}
		for i, want := range expected {
			if items[i].(map[string]any)["value"] != want {
				t.Fatalf("%s %s bar %d: %v", field, period, i, items)
			}
		}
	}
	check("TOTAL_REVENUE", "TTM", "2020-07-20")
	check("TOTAL_REVENUE", "TTM", "2020-07-22", 100)
	check("TOTAL_REVENUE", "TTM", "2021-02-01", 100, 140, 180)
	check("TOTAL_REVENUE", "FH", "2021-02-01") // na for a quarterly reporter
	check("TOTAL_REVENUE", "FY", "2021-02-01", 100)
	check("TOTAL_ASSETS", "FY", "2021-02-01", 400)
	check("TOTAL_ASSETS", "FH", "2021-02-01")
	check("PRETAX_INCOME", "TTM", "2021-02-01", -18)
	check("EARNINGS_PER_SHARE_BASIC", "FY", "2021-02-01")
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockFinancialStatements','7777','2020-06-30','annualRevenue','{"type":"Revenue","value":105}',2),
		('TaiwanStockFinancialStatements','7777','2020-06-30','annualEPS','{"type":"EPS","value":1.25}',2),
		('TaiwanStockFinancialStatements','7777','2020-06-30','halfEPS','{"type":"EPS","value":0}',2);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,date+interval '30 days',date+interval '30 days','https://mops.twse.com.tw/',
		  jsonb_build_object('period_months',CASE WHEN record_key='halfEPS' THEN 6 ELSE 12 END,'fiscal_year_end_month',6),revision
		FROM dataset_records WHERE symbol='7777' AND revision=2`)
	check("EARNINGS_PER_SHARE_BASIC", "FY", "2020-07-29")
	check("EARNINGS_PER_SHARE_BASIC", "FY", "2021-02-01", 1.25)
	check("EARNINGS_PER_SHARE_BASIC", "FH", "2021-02-01")
	check("TOTAL_REVENUE", "FY", "2020-07-29", 100)
	check("TOTAL_REVENUE", "FY", "2021-02-01", 105)
	f.sql(t, `UPDATE research_publications SET evidence=evidence-'fiscal_year_end_month' WHERE symbol='7777'`)
	check("TOTAL_REVENUE", "FY", "2021-02-01")
	check("TOTAL_REVENUE", "TTM", "2021-02-01", 100, 140, 180)
	f.sql(t, `DELETE FROM research_publications WHERE symbol='7777' AND record_key='Revenue' AND period='2020-03-31';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockFinancialStatements','7777','2020-02-29','shiftedQuarter','{"type":"Revenue","value":30}',1);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision) VALUES
		('TaiwanStockFinancialStatements','7777','2020-02-29','shiftedQuarter','2020-03-12','2020-03-12',
		 'https://mops.twse.com.tw/','{"period_months":3}',1)`)
	check("TOTAL_REVENUE", "TTM", "2021-02-01")

	// A half-year reporter without the quarters in between keeps its FH values.
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('7778','半年報','tpex','stock');
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,'7778',ending::date,metric,jsonb_build_object('type',metric,'value',amount),1
		FROM (VALUES ('TaiwanStockFinancialStatements','Revenue','2020-06-30',50),
		  ('TaiwanStockBalanceSheet','TotalAssets','2020-06-30',200),
		  ('TaiwanStockBalanceSheet','TotalAssets','2020-12-31',260)) AS m(dataset,metric,ending,amount);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,date+interval '40 days',date+interval '41 days','https://mops.twse.com.tw/',
		  '{"period_months":6,"fiscal_year_end_month":12}',revision FROM dataset_records WHERE symbol='7778';
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		SELECT DISTINCT symbol,date+1,10,10,100,'tpex','fixture',1 FROM dataset_records WHERE symbol='7778'`)
	halfYear := func(field string, expected ...float64) {
		t.Helper()
		code, res := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TPEX:7778?function=financial&field="+field+"&period=FH&end=2021-03-01", nil)
		items, _ := res["items"].([]any)
		if code != 200 || len(items) != len(expected) {
			t.Fatalf("%s FH: %d %v", field, code, res)
		}
		for i, want := range expected {
			if items[i].(map[string]any)["value"] != want {
				t.Fatalf("%s FH: %v", field, items)
			}
		}
	}
	halfYear("TOTAL_REVENUE", 50)
	halfYear("TOTAL_ASSETS", 200, 260)
}
