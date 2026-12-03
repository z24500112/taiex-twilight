package httpapi

import (
	"testing"
	"time"
)

func TestPineFinancialTSMCFiledQuarters(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('2330','台積電','twse','stock'),('2331','其他公司','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		SELECT symbol,day,10,10,100,'twse','fixture',1 FROM instruments
		CROSS JOIN (VALUES (date '2025-03-31'),(date '2025-04-01'),(date '2025-06-30'),
		                   (date '2025-07-01'),(date '2025-09-30'),(date '2025-10-01')) d(day)
		WHERE symbol IN ('2330','2331');`)
	// FinMind stores monetary amounts in TWD. These are the individual quarter
	// amounts in the three filed statements, expanded from thousands of TWD.
	type metricCase struct {
		key, field string
		amounts    [3]int64
	}
	metrics := []metricCase{
		{"Revenue", "TOTAL_REVENUE", [3]int64{839253664000, 933791869000, 989918318000}},
		{"GrossProfit", "GROSS_PROFIT", [3]int64{493395076000, 547369238000, 588542829000}},
		{"OperatingIncome", "OPER_INCOME", [3]int64{407080808000, 463423638000, 500684818000}},
		{"PreTaxIncome", "PRETAX_INCOME", [3]int64{430895412000, 493035204000, 525369023000}},
		{"TotalNonoperatingIncomeAndExpense", "TOTAL_NON_OPER_INCOME", [3]int64{23814604000, 29611566000, 24684205000}},
	}
	balances := []metricCase{
		{"CurrentTaxLiabilities", "INCOME_TAX_PAYABLE", [3]int64{217332999000, 182884380000, 116731894000}},
		{"NoncontrollingInterests", "MINORITY_INTEREST", [3]int64{37461877000, 35557875000, 37270830000}},
		{"TotalLiabilitiesEquity", "TOTAL_LIABILITIES_SHRHLDRS_EQUITY", [3]int64{7133287420000, 7006349549000, 7354107076000}},
	}
	periods := []string{"2025-03-31", "2025-06-30", "2025-09-30"}
	sources := make(map[string]string)
	for dataset, cases := range map[string][]metricCase{"TaiwanStockFinancialStatements": metrics, "TaiwanStockBalanceSheet": balances} {
		for _, metric := range cases {
			sources[metric.field] = dataset
			for i, period := range periods {
				f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
				SELECT $4,symbol,$1::date,$2,
				  jsonb_build_object('stock_id',symbol,'date',$1::date,'type',$2::text,'value',$3::bigint),1
				FROM instruments WHERE symbol IN ('2330','2331')`, period, metric.key, metric.amounts[i], dataset)
			}
		}
	}
	check := func(symbol, field, interval, end string, amounts ...int64) []any {
		t.Helper()
		path := "/pine-data/TWSE:" + symbol + "?function=financial&field=" + field + "&period=" + interval + "&end=" + end
		code, result := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 || result["unit"] != "TWD" || result["dataset"] != sources[field] {
			t.Fatalf("%s: status %d, response %v", path, code, result)
		}
		items := result["items"].([]any)
		if len(items) != len(amounts) {
			t.Fatalf("%s: got %v, want %v", path, items, amounts)
		}
		for i, want := range amounts {
			if items[i].(map[string]any)["value"] != float64(want) {
				t.Fatalf("%s bar %d: got %v, want %d", path, i, items[i], want)
			}
		}
		return items
	}
	for _, metric := range metrics {
		cutoffs := [][2]string{
			{"2025-05-12", "2025-05-13"}, {"2025-08-11", "2025-08-12"}, {"2025-11-10", "2025-11-11"},
		}
		amounts := metric.amounts
		if metric.field == "PRETAX_INCOME" {
			// The associates' profits are available in the full filings, which
			// have separate release evidence from the earlier headline totals.
			cutoffs = [][2]string{{"2025-05-14", "2025-05-15"}, {"2025-08-13", "2025-08-14"}, {"2025-11-13", "2025-11-14"}}
			amounts = [3]int64{429527105000, 491814256000, 523944285000}
		}
		for i, dates := range cutoffs {
			check("2330", metric.field, "FQ", dates[0], amounts[:i]...)
			items := check("2330", metric.field, "FQ", dates[1], amounts[:i+1]...)
			end, err := time.Parse(time.RFC3339, periods[i]+"T04:00:00Z")
			if err != nil || items[i].(map[string]any)["time"] != float64(end.UnixMilli()) {
				t.Fatalf("%s Q%d fiscal anchor: %v", metric.field, i+1, items[i])
			}
		}
	}
	revenue := metrics[0].amounts
	for _, balance := range balances {
		for i, dates := range [][2]string{{"2025-05-14", "2025-05-15"}, {"2025-08-13", "2025-08-14"}, {"2025-11-13", "2025-11-14"}} {
			check("2330", balance.field, "FQ", dates[0], balance.amounts[:i]...)
			check("2330", balance.field, "FQ", dates[1], balance.amounts[:i+1]...)
		}
		// These are quarterly statements. The native half-year requests
		// in the 2330-fh balance sheet export have no observations.
		check("2330", balance.field, "FH", "2025-11-15")
		// An issuer without curated filings reads its own provider statements
		// once each statutory filing deadline has passed.
		check("2331", balance.field, "FQ", "2025-11-15", balance.amounts[:]...)
	}
	check("2330", "TOTAL_REVENUE", "FH", "2025-08-15")
	check("2330", "TOTAL_REVENUE", "TTM", "2025-11-15")
	check("2331", "TOTAL_REVENUE", "FQ", "2025-11-13", metrics[0].amounts[:2]...)
	check("2331", "TOTAL_REVENUE", "FQ", "2025-11-15", metrics[0].amounts[:]...)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','933791869001'),revision=2
		WHERE symbol='2330' AND date='2025-06-30' AND record_key='Revenue';
		UPDATE dataset_records SET payload=jsonb_set(payload,'{stock_id}','"2331"')
		WHERE symbol='2330' AND date='2025-09-30' AND record_key='Revenue'`)
	check("2330", "TOTAL_REVENUE", "FQ", "2025-11-15", revenue[0])
	check("2330", "TOTAL_REVENUE", "FH", "2025-11-15")
	f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,'2025-04-23T08:00:00+08','2025-04-23T10:00:00+08',
		 'https://example.com/earlier-publication','{"period_months":3}',revision
		FROM dataset_records WHERE symbol='2330' AND date='2025-03-31' AND record_key='Revenue'`)
	check("2330", "TOTAL_REVENUE", "FQ", "2025-04-22")
	check("2330", "TOTAL_REVENUE", "FQ", "2025-04-23", revenue[0])

	f.sql(t, `INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		VALUES ('2330','2024-03-28',10,10,100,'twse','fixture',1),('2330','2024-03-29',10,10,100,'twse','fixture',1),
		       ('2330','2024-04-01',10,10,100,'twse','fixture',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		VALUES ('TaiwanStockFinancialStatements','2330','2024-03-31','Revenue','{"type":"Revenue","value":1000000}',1);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		VALUES ('TaiwanStockFinancialStatements','2330','2024-03-31','Revenue','2024-05-01 00:00Z','2024-05-01 00:00Z',
		        'https://example.com/quarter-end-fixture','{"period_months":3}',1)`)
	items := check("2330", "TOTAL_REVENUE", "FQ", "2024-05-01", 1000000)
	bar, _ := time.Parse(time.RFC3339, "2024-03-29T04:00:00Z")
	if items[0].(map[string]any)["time"] != float64(bar.UnixMilli()) {
		t.Fatal("fiscal period ending Sunday must use Friday's observed hour", items[0])
	}
}

func TestPineFinancialFiledOperatingCostsAndBalance(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('2330','台積電','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		SELECT '2330',day,10,10,100,'twse','fixture',1
		FROM (VALUES (date '2025-03-31'),(date '2025-04-01'),(date '2025-06-30'),(date '2025-07-01'),
		             (date '2025-09-30'),(date '2025-10-01'),(date '2025-12-31'),(date '2026-01-02'),
		             (date '2026-03-31'),(date '2026-04-01'),(date '2026-06-30'),(date '2026-07-01'),
		             (date '2026-09-30'),(date '2026-10-01')) d(day);`)
	dates := []struct{ period, utcHour, before, public string }{
		{"2025-03-31", "04", "2025-05-14", "2025-05-15"},
		{"2025-06-30", "04", "2025-08-13", "2025-08-14"},
		{"2025-09-30", "04", "2025-11-13", "2025-11-14"},
		{"2025-12-31", "05", "2026-02-25", "2026-02-26"},
		{"2026-03-31", "04", "2026-05-14", "2026-05-15"},
		{"2026-06-30", "04", "2026-08-13", "2026-08-14"},
		{"2026-09-30", "04", "2026-11-12", "2026-11-13"},
	}
	// Consolidated statements give values in thousands of TWD. FinMind expands
	// these to TWD, and reports operating expenses as a separate subtotal.
	const balance = "TaiwanStockBalanceSheet"
	const income = "TaiwanStockFinancialStatements"
	metrics := []struct {
		dataset, key, field string
		thousands           [7]int64
	}{
		{balance, "CapitalSurplus", "ADDITIONAL_PAID_IN_CAPITAL", [7]int64{73307187, 73326265, 73361113, 73445601, 73665831, 72290839, 72318974}},
		{balance, "PropertyPlantAndEquipment", "PPE_TOTAL_NET", [7]int64{3400806154, 3386206352, 3499340761, 3691840916, 3954679396, 4302880478, 4526488375}},
		{balance, "RetainedEarnings", "RETAINED_EARNINGS", [7]int64{4162277269, 4430887293, 4753530544, 5103501560, 5520488484, 6051113099, 6633144580}},
		{income, "CostOfGoodsSold", "COST_OF_GOODS", [7]int64{345858588, 386422631, 401375489, 394103585, 382808019, 410069555, 501864634}},
		{income, "OperatingExpenses", "", [7]int64{85186056, 84508339, 87764445, 88190790, 94005657, 98982083, 116436437}},
	}
	for _, metric := range metrics {
		for i, dt := range dates {
			f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
				VALUES ($1,'2330',$2::date,$3,jsonb_build_object('stock_id','2330','date',$2::date,'type',$3::text,'value',$4::bigint),1)`,
				metric.dataset, dt.period, metric.key, metric.thousands[i]*1000)
		}
	}
	path := func(field, period, end string) string {
		return "/pine-data/TWSE:2330?function=financial&field=" + field + "&period=" + period + "&end=" + end
	}
	check := func(field, dataset, period, end string, thousands ...int64) []any {
		t.Helper()
		url := path(field, period, end)
		code, result := otpHTTP(t, f.client, f.srv.URL, "GET", url, nil)
		if code != 200 || result["unit"] != "TWD" || result["dataset"] != dataset {
			t.Fatalf("%s: status %d, response %v", url, code, result)
		}
		items := result["items"].([]any)
		if len(items) != len(thousands) {
			t.Fatalf("%s: got %v, want %d values", url, items, len(thousands))
		}
		for i, amount := range thousands {
			expected := float64(amount * 1000)
			if field == "RETAINED_EARNINGS" || field == "ADDITIONAL_PAID_IN_CAPITAL" || field == "COST_OF_GOODS" {
				expected = expected / 1_000_000 * 1_000_000
			}
			if value := items[i].(map[string]any)["value"]; value != expected {
				t.Fatalf("%s bar %d: got %v, want %d", url, i, value, amount*1000)
			}
		}
		return items
	}
	checkQuarters := func(field, dataset string, thousands [7]int64) {
		t.Helper()
		for i, dt := range dates {
			check(field, dataset, "FQ", dt.before, thousands[:i]...)
			items := check(field, dataset, "FQ", dt.public, thousands[:i+1]...)
			bar, err := time.Parse(time.RFC3339, dt.period+"T"+dt.utcHour+":00:00Z")
			if err != nil || items[i].(map[string]any)["time"] != float64(bar.UnixMilli()) {
				t.Fatalf("%s quarter %s: wrong bar %v", field, dt.period, items[i])
			}
		}
	}
	// The Pine fields select components of these balances in the equity note.
	checkQuarters(metrics[0].field, balance, [7]int64{25597436, 25597436, 26354825, 26354830, 26737781, 26737781, 27102861})
	ppe := [7]int64{3442109570, 3430064270, 3542609617, 3735759826, 4000644989, 4357775683, 4582608309}
	checkQuarters(metrics[1].field, balance, ppe)
	checkQuarters(metrics[2].field, balance, [7]int64{3887668969, 4156298071, 4297442271, 4741741414, 5230094237, 5775543271, 6357602836})
	// Standardized cost includes the nonproduction depreciation and amortization
	// in the expense notes. Compare each quarter with the native cost export.
	costs := [7]int64{-357938693, -397353238, -412049195, -405140020, -395624278, -423429004, -516896605}
	checkQuarters(metrics[3].field, income, costs)
	const total = "TOTAL_OPER_EXPENSE"
	totals := [7]int64{-431044644, -470930970, -489139934, -482294375, -476813676, -509051638, -618301071}
	checkQuarters(total, income, totals)
	const cutoff = "2026-11-13"
	check("PPE_TOTAL_NET", balance, "FH", cutoff)
	check("PPE_TOTAL_NET", balance, "FY", cutoff, ppe[3])
	check("COST_OF_GOODS", income, "FH", cutoff)
	check("COST_OF_GOODS", income, "FY", cutoff, -1572481146)
	check(total, income, "FY", cutoff, -1873409923)
	check(total, income, "FH", cutoff) // na for a quarterly reporter, as in the v6 TSMC probe
	check(total, income, "TTM", cutoff, -1873409923, -1919178955, -1957299623, -2086460760)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','116436437001'),revision=2
		WHERE symbol='2330' AND date='2026-09-30' AND record_key='OperatingExpenses'`)
	check("COST_OF_GOODS", income, "FQ", cutoff, costs[:]...)
	check(total, income, "FQ", cutoff, totals[:6]...)
	check(total, income, "TTM", cutoff, -1873409923, -1919178955, -1957299623)

	f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		SELECT dataset,symbol,date,record_key,'2026-11-13T19:02:30+08','2026-11-13T19:02:30+08',
		 'https://example.com/test-conflicting-fiscal-classification','{"period_months":6,"fiscal_year_end_month":12}',revision
		FROM dataset_records WHERE symbol='2330' AND date='2026-09-30' AND record_key='OperatingExpenses'`)
	check(total, income, "FQ", cutoff, totals[:6]...)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','4526488375001'),revision=2
		WHERE symbol='2330' AND date='2026-09-30' AND record_key='PropertyPlantAndEquipment'`)
	check("PPE_TOTAL_NET", balance, "FQ", cutoff, ppe[:6]...)
}
