package httpapi

import (
	"math"
	"testing"
)

// Delta Electronics' statements and MOPS reports of six quarters. The amounts
// beside each row of wanted values are TradingView's, read on 2026-12-31.
func TestPineEarningsOfYearsAndDilutedOnes(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2308','台達電','twse','stock'),('9999','沒有合併財報','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT s,d::date,300,1000,'twse','test',1 FROM unnest(ARRAY['2308','9999']) s, unnest(ARRAY['2025-03-31','2025-06-30','2025-09-30','2025-12-31']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT dataset,s,d::date,type,jsonb_build_object('date',d,'stock_id',s,'type',type,'value',value),1
		FROM unnest(ARRAY['2308','9999']) s, (VALUES
			('2024-06-30',3.83,9948067000),('2024-09-30',4.75,12339230000),('2024-12-31',2.76,7177564000),('2025-03-31',3.94,10230942000),
			('2025-06-30',5.37,13948044000),('2025-09-30',7.16,18605724000),('2025-12-31',6.67,17323689000)) q(d,eps,income)
		CROSS JOIN LATERAL (VALUES ('TaiwanStockFinancialStatements','EPS',eps),('TaiwanStockFinancialStatements','EquityAttributableToOwnersOfParent',income),
			('TaiwanStockBalanceSheet','OrdinaryShare',25975433000),('TaiwanStockBalanceSheet','Equity',250000000000),
			('TaiwanStockBalanceSheet','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',0)) l(dataset,type,value);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockShareholding',s,d::date,'','{"NumberOfSharesIssued":2597543329}',1
		FROM unnest(ARRAY['2308','9999']) s, unnest(ARRAY['2025-03-31','2025-06-30','2025-09-30','2025-12-31']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'MOPSIncomeStatement','2308',d::date,code||'/'||months,jsonb_build_object('type',code,'label',label,'months',months,'value',value),1 FROM (VALUES
			('2024-06-30',3,3830,3820),('2024-09-30',3,4750,4740),('2024-09-30',9,10800,10760),('2024-12-31',12,13560,13510),('2025-03-31',3,3940,3930),
			('2025-06-30',3,5370,5360),('2025-09-30',3,7160,7150),('2025-09-30',9,16470,16430),('2025-12-31',12,23140,23080)) r(d,months,basic,diluted)
		CROSS JOIN LATERAL (VALUES ('9750','Total basic earnings per share',basic),('9850','Total diluted earnings per share',diluted),
			('9810','Diluted earnings (loss) per share from continuing operations',1)) l(code,label,value)`)
	read := func(symbol, field, period, end string) []restatedPoint {
		return readRestated(t, f, symbol, "function=financial&period="+period+"&field="+field+"&end="+end)
	}
	days := []string{"2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"}
	points := func(values ...float64) []restatedPoint {
		out := []restatedPoint{}
		for i, value := range values {
			out = append(out, restatedPoint{days[i], value})
		}
		return out
	}
	for _, tc := range []struct {
		field, period string
		want          []restatedPoint
	}{
		{"EARNINGS_PER_SHARE_BASIC", "FQ", points(3.9387, 5.3697, 7.1628, 6.6693)},
		// The first trailing years reach quarters without a bar, which have
		// the provider's 2 decimals: 15.2821, 16.8220, 19.2344 and 23.1405.
		{"EARNINGS_PER_SHARE_BASIC", "TTM", points(15.2787, 16.8184, 19.2312, 23.1405)},
		{"EARNINGS_PER_SHARE_BASIC", "FY", []restatedPoint{{"2025-12-31", 23.1405}}},
		// 3.9265, 5.3582, 7.1497 and 6.6461; 15.2406, 16.7746, 19.1868 and
		// 23.0805; 23.0760.
		{"EARNINGS_PER_SHARE_DILUTED", "FQ", points(3.93, 5.36, 7.15, 6.65)},
		{"EARNINGS_PER_SHARE_DILUTED", "TTM", points(15.24, 16.78, 19.19, 23.09)},
		{"EARNINGS_PER_SHARE", "TTM", points(15.24, 16.78, 19.19, 23.09)},
		{"EARNINGS_PER_SHARE_DILUTED", "FY", []restatedPoint{{"2025-12-31", 23.08}}},
	} {
		checkRestated(t, tc.field+" "+tc.period, read("TWSE:2308", tc.field, tc.period, "2026-04-10"), tc.want, 1.01e-4)
	}
	// Reports not yet due are not known.
	checkRestated(t, "trailing year in the summer", read("TWSE:2308", "EARNINGS_PER_SHARE_DILUTED", "TTM", "2025-08-20"), points(15.24, 16.78), 1e-9)
	checkRestated(t, "fiscal year before its report", read("TWSE:2308", "EARNINGS_PER_SHARE_BASIC", "FY", "2026-02-10"), nil, 0)
	// An issuer without a consolidated report has no diluted amount, and its
	// fiscal year is the sum of the provider's quarters.
	checkRestated(t, "trailing year without a report", read("TWSE:9999", "EARNINGS_PER_SHARE_BASIC", "TTM", "2026-04-10"), points(15.2787, 16.8184, 19.2312, 23.1405), 1.01e-4)
	checkRestated(t, "fiscal year without a report", read("TWSE:9999", "EARNINGS_PER_SHARE_BASIC", "FY", "2026-04-10"), []restatedPoint{{"2025-12-31", 23.1405}}, 1e-9)
	checkRestated(t, "diluted without a report", read("TWSE:9999", "EARNINGS_PER_SHARE_DILUTED", "TTM", "2026-04-10"), nil, 0)
}

// Quarters whose net income over the issuer's shares is not what a share
// earned, or whose report counts other shares.
func TestPineQuarterEarningsFollowTheReport(t *testing.T) {
	for _, tc := range []struct {
		name, quarter, bar       string
		provider, income, shares float64
		preferred                float64
		ratios                   map[string]float64
		terms                    pineIssueTerms
		stated                   map[string]map[int]pineStatedEarnings
		want                     float64
	}{
		{"2887 before preference dividends", "2022-06-30", "2022-06-30", .17, 2332894000, 11409383200, 8e9, map[string]float64{"2022-08-24": 1.0495}, pineIssueTerms{},
			map[string]map[int]pineStatedEarnings{"2022-06-30": {3: {.17, .17, true}}}, .17},
		{"2887's fourth quarter", "2022-12-31", "2022-12-30", .51, 6591564000, 11974147600, 11e9, map[string]float64{"2022-08-24": 1.0495}, pineIssueTerms{},
			map[string]map[int]pineStatedEarnings{"2022-09-30": {9: {.58, .58, true}}, "2022-12-31": {12: {1.09, 1.09, true}}}, .51},
		{"6415 before its split into four", "2022-06-30", "2022-06-30", 5.53, 2090776000, 95022700, 0, map[string]float64{"2022-07-13": 4}, pineIssueTerms{},
			map[string]map[int]pineStatedEarnings{"2022-06-30": {3: {5.53, 5.4, true}}}, 22.12},
		{"2603 in the quarter of its capital reduction", "2022-09-30", "2022-09-30", 37.25, 100698049000, 2116420100, 0, map[string]float64{"2022-09-19": .4},
			pineIssueTerms{reductions: []pineCapitalReduction{{Date: "2022-09-19", Retained: .4}}},
			map[string]map[int]pineStatedEarnings{"2022-09-30": {3: {37.25, 37, true}}}, 47.5794},
		{"3664, whose provider amount is another", "2025-06-30", "2025-06-30", .28, -120908000, 59525400, 0, nil, pineIssueTerms{},
			map[string]map[int]pineStatedEarnings{"2025-06-30": {3: {-2.03, -2.03, true}}}, -2.0312},
		{"2412, a little off the report", "2026-06-30", "2026-06-30", 1.38, 10641391000, 7757446500, 0, nil, pineIssueTerms{},
			map[string]map[int]pineStatedEarnings{"2026-06-30": {3: {1.38, 1.37, true}}}, 1.3718},
		{"2474, whose provider has the year in its fourth quarter", "2024-12-31", "2024-12-31", 19.4, 3758000000, 680400000, 0, nil, pineIssueTerms{},
			map[string]map[int]pineStatedEarnings{"2024-09-30": {9: {13.88, 13.8, true}}, "2024-12-31": {12: {19.4, 19.2, true}}}, 5.5232},
		{"without a report", "2026-06-30", "2026-06-30", 1.38, 10641391000, 7757446500, 0, nil, pineIssueTerms{}, nil, 1.3718},
	} {
		of := func(value float64) map[string]float64 { return map[string]float64{tc.bar: value} }
		got := pineQuarterEarnings(of(tc.provider), of(tc.income), of(tc.shares), of(tc.preferred), tc.ratios, tc.terms, tc.stated)[tc.bar]
		if math.Abs(got-tc.want) > 5.1e-5 {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
	for _, tc := range []struct {
		report              pineStatedEarnings
		basic, within, want float64
	}{
		{pineStatedEarnings{3.94, 3.93, true}, 3.9387, .005, 3.93},
		{pineStatedEarnings{3.94, 3.94, true}, 3.9387, .005, 3.9387}, // no dilution to see
		{pineStatedEarnings{-1.2, -1.2, true}, -1.2034, .005, -1.2034},
		{pineStatedEarnings{5.53, 5.4, true}, 22.12, .005, 22.12 * 5.4 / 5.53}, // in the shares before a split
	} {
		if got := tc.report.diluted(tc.basic, tc.within); math.Abs(got-tc.want) > 1e-9 {
			t.Errorf("diluted %v beside %v: %v, want %v", tc.report, tc.basic, got, tc.want)
		}
	}
}
