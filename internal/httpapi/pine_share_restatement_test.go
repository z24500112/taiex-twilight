package httpapi

import (
	"encoding/json"
	"math"
	"testing"
	"time"

	"twstock/internal/realtime"
)

// The wanted amounts are TradingView's, read on 2026-12-27 from the daily chart
// TWSE:8926 with request.financial(..., gaps = barmerge.gaps_on) and
// request.dividends(..., dividends.net). The statements, policies and prices
// are the public ones of the issuers.
func seedRestatement(t *testing.T, f *recoveryFixture) {
	t.Helper()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('8926','台汽電','twse','stock'),('2884','玉山金','twse','stock'),('2614','東森','twse','stock'),('2330','台積電','twse','stock'),
		('2317','鴻海','twse','stock'),('6488','環球晶','tpex','stock'),('2603','長榮','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT s,d::date,c,1000,CASE s WHEN '6488' THEN 'tpex' ELSE 'twse' END,'test',1 FROM (VALUES
		 ('8926','2021-09-30',38),('8926','2022-09-30',31),('8926','2022-12-30',32),('8926','2023-03-31',43),('8926','2023-04-18',50.4),('8926','2023-04-19',48),
		 ('8926','2023-06-30',54),('8926','2023-07-21',50),('8926','2025-09-30',46),('8926','2025-12-31',40.9),('8926','2026-03-26',46.6),('8926','2026-03-27',45),
		 ('8926','2026-03-31',43.2),('8926','2026-04-01',44),
		 ('2884','2024-07-24',28.9),('2884','2024-07-26',27.5),('2884','2025-07-21',33),('2884','2025-07-22',32),('2884','2026-03-31',34),('2884','2026-06-30',35),('2884','2026-07-01',35),
		 ('2614','2026-10-05',19.1),('2614','2026-10-06',15.95),('2603','2022-06-29',90),
		 ('2330','2021-09-30',580),('2330','2021-12-30',615),('2317','2021-09-30',105),('2317','2021-12-30',104),
		 ('6488','2021-09-30',787),('6488','2021-12-30',888)) p(s,d,c)`)
	statement := func(symbol, date, bar string, parent, minority, capital, held, issued, income int64, eps float64) {
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			SELECT dataset,$1,$2::date,type,jsonb_build_object('date',$2::text,'stock_id',$1::text,'type',type,'value',value),1 FROM (VALUES
			 ('TaiwanStockBalanceSheet','Equity',$3::numeric+$4::numeric),('TaiwanStockBalanceSheet','NoncontrollingInterests',$4),
			 ('TaiwanStockBalanceSheet','EquityAttributableToOwnersOfParent',$3),('TaiwanStockBalanceSheet','OrdinaryShare',$5),('TaiwanStockBalanceSheet','CapitalStock',$5),
			 ('TaiwanStockBalanceSheet','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',$6),
			 ('TaiwanStockFinancialStatements','EquityAttributableToOwnersOfParent',$7),('TaiwanStockFinancialStatements','EPS',$8::numeric)) l(dataset,type,value)`,
			symbol, date, parent, minority, capital, held, income, eps)
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			VALUES('TaiwanStockShareholding',$1,$2::date,'',jsonb_build_object('NumberOfSharesIssued',$3::bigint),1)`, symbol, bar, issued)
	}
	statement("8926", "2021-09-30", "2021-09-30", 11620625000, 142807000, 5890486000, 0, 589048595, 146461000, .25)
	statement("8926", "2022-09-30", "2022-09-30", 11076750000, 155750000, 5890486000, 0, 589048595, 190428000, .32)
	statement("8926", "2022-12-31", "2022-12-30", 11693409000, 156831000, 5890486000, 0, 589048595, 600085000, 1.02)
	statement("8926", "2023-03-31", "2023-03-31", 12366973000, 159223000, 5890486000, 0, 589048595, 677679000, 1.15)
	statement("8926", "2023-06-30", "2023-06-30", 15179814000, 159062000, 6890486000, 0, 689048595, 283455000, .43)
	statement("8926", "2025-09-30", "2025-09-30", 15358362000, 0, 7302820000, 0, 730282000, 135769000, .19)
	statement("8926", "2025-12-31", "2025-12-31", 15775023000, 0, 7302820000, 0, 730282000, 427147000, .59)
	statement("8926", "2026-03-31", "2026-03-31", 17441583000, 11083465000, 7302820000, 0, 730282000, 1543873000, 2.11)
	statement("2884", "2026-03-31", "2026-03-31", 284736164000, 410658000, 161740000000, 0, 16174000000, 10056957000, 0.62)
	statement("2884", "2026-06-30", "2026-06-30", 281773104000, 397382000, 161920000000, 0, 16174000000, 11377412000, .7)
	statement("2330", "2021-09-30", "2021-09-30", 2076020062000, 2300248000, 259303805000, 0, 25930380458, 156258287000, 6.03)
	statement("2330", "2021-12-31", "2021-12-30", 2168286553000, 2446652000, 259303805000, 0, 25930380458, 166232291000, 6.42)
	statement("2317", "2021-09-30", "2021-09-30", 1329484059000, 183670620000, 138629906000, 1483078, 13862990609, 36983625000, 2.67)
	statement("2317", "2021-12-31", "2021-12-30", 1380457310000, 192802808000, 138629906000, 1483078, 13862990609, 44395380000, 3.2)
	statement("6488", "2021-09-30", "2021-09-30", 47411348000, 0, 4372500000, 2013000, 437250000, 3104662000, 7.13)
	statement("6488", "2021-12-31", "2021-12-30", 45631503000, 0, 4372500000, 2013000, 437250000, 2120358000, 4.87)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','8926','2023-04-25','r','{"CashIncreaseSubscriptionRate":13.581222445,"CashIncreaseSubscriptionpRrice":30.31,"StockExDividendTradingDate":"2023-04-19","AnnouncementDate":"2023-04-12"}',1),
		('TaiwanStockDividend','8926','2023-07-29','s','{"StockEarningsDistribution":0.59841069,"StockExDividendTradingDate":"2023-07-21","AnnouncementDate":"2023-07-10"}',1),
		('TaiwanStockDividend','8926','2026-04-04','r','{"CashIncreaseSubscriptionRate":10.954672305,"CashIncreaseSubscriptionpRrice":32.73,"StockExDividendTradingDate":"2026-03-27","AnnouncementDate":"2026-03-20"}',1),
		('TaiwanStockDividend','2884','2024-07-31','s','{"StockEarningsDistribution":0.20033197,"StockExDividendTradingDate":"2024-07-25","AnnouncementDate":"2024-07-04"}',1),
		('TaiwanStockDividend','2884','2025-07-28','s','{"StockEarningsDistribution":0.10015129,"StockExDividendTradingDate":"2025-07-22","AnnouncementDate":"2025-07-01"}',1),
		('TaiwanStockDividend','2614','2026-10-12','s','{"CashIncreaseSubscriptionRate":30.556282065,"CashIncreaseSubscriptionpRrice":12.8,"StockEarningsDistribution":0.8,"CashEarningsDistribution":0.4,"CashExDividendTradingDate":"2026-10-06","StockExDividendTradingDate":"2026-10-06","AnnouncementDate":"2026-09-25"}',1),
		('TaiwanStockDividendResult','8926','2025-07-01','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":2.1}',1),
		('TaiwanStockDividendResult','8926','2026-07-02','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":2.119737}',1),
		('TaiwanStockDividendResult','2884','2024-07-26','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":1.2}',1),
		('TaiwanStockDividendResult','2884','2025-07-22','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":1.2}',1),
		('TaiwanStockDividendResult','2614','2026-10-06','','{"stock_or_cache_dividend":"權息","stock_and_cache_dividend":2.97}',1),
		('TaiwanStockDividendResult','2603','2022-06-29','','{"stock_or_cache_dividend":"息","stock_and_cache_dividend":18}',1),
		('TaiwanStockShareholding','2603','2022-09-19','','{"NumberOfSharesIssued":5291050204}',1),
		('TaiwanStockShareholding','2603','2022-09-20','','{"NumberOfSharesIssued":2116420082}',1),
		('TaiwanStockCapitalReductionReferencePrice','2603','2022-09-19','','{"PostReductionReferencePrice":187,"ClosingPriceonTheLastTradingDay":80.8,"ReasonforCapitalReduction":"Cash refund"}',1)`)
}

type restatedPoint struct {
	date  string // the trading day in New York for a statement, in Taipei for a payout
	value float64
}

func readRestated(t *testing.T, f *recoveryFixture, symbol, query string) []restatedPoint {
	t.Helper()
	status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+symbol+"?"+query, nil)
	items, ok := body["items"].([]any)
	if status != 200 || !ok {
		t.Fatalf("%s %s: %d %v", symbol, query, status, body)
	}
	newYork, _ := time.LoadLocation("America/New_York")
	points := []restatedPoint{}
	for _, item := range items {
		point := item.(map[string]any)
		value, known := point["value"].(float64)
		if !known {
			value = math.NaN()
		}
		zone := newYork
		if point["closeTime"] != nil {
			zone = realtime.Taipei
		}
		points = append(points, restatedPoint{time.UnixMilli(int64(point["time"].(float64))).In(zone).Format(time.DateOnly), value})
	}
	return points
}

func checkRestated(t *testing.T, name string, got, want []restatedPoint, within float64) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: %v, want %v", name, got, want)
	}
	for i, point := range want {
		same := math.IsNaN(got[i].value) && math.IsNaN(point.value) || math.Abs(got[i].value-point.value) <= within
		if got[i].date != point.date || !same {
			t.Errorf("%s: %v, want %v", name, got[i], point)
		}
	}
}

func TestPinePerShareAmountsAreRestatedForLaterShareActions(t *testing.T) {
	f := recoverySetup(t)
	seedRestatement(t, f)
	field := func(name, end string) string { return "function=financial&period=FQ&field=" + name + "&end=" + end }
	// Two rights issues and a stock dividend: 1.05004846, 1.05984107 and 1.03027568.
	checkRestated(t, "book value", readRestated(t, f, "TWSE:8926", field("BOOK_VALUE_PER_SHARE", "2026-12-24")), []restatedPoint{
		{"2021-09-30", 17.20579}, {"2022-09-30", 16.40051}, {"2022-12-30", 17.31355}, {"2023-03-31", 18.31085}, {"2023-06-30", 20.1754},
		{"2025-09-30", 20.41272}, {"2025-12-31", 20.9665}, {"2026-03-31", 23.88335}}, 1.5e-5)
	checkRestated(t, "shares", readRestated(t, f, "TWSE:8926", field("TOTAL_SHARES_OUTSTANDING", "2026-12-24")), []restatedPoint{
		{"2021-09-30", 675390512.4}, {"2022-09-30", 675390512.4}, {"2022-12-30", 675390512.4}, {"2023-03-31", 675390512.4}, {"2023-06-30", 752392220.3},
		{"2025-09-30", 752391784.1}, {"2025-12-31", 752391784.1}, {"2026-03-31", 730282000}}, 600)
	// The quarters of 2021 Q3 and 2023 Q2 are .2167 and .3953 on TradingView,
	// over the shares of their days and not of their last one.
	checkRestated(t, "earnings", readRestated(t, f, "TWSE:8926", field("EARNINGS_PER_SHARE_BASIC", "2026-12-24")), []restatedPoint{
		{"2021-09-30", .2169}, {"2022-09-30", .282}, {"2022-12-30", .8885}, {"2023-03-31", 1.0034}, {"2023-06-30", .3767},
		{"2025-09-30", .1804}, {"2025-12-31", .5677}, {"2026-03-31", 2.1141}}, 1e-9)

	// The day before the rights issue of 2026-03-27 knows nothing of it, and
	// every amount stays on its own day.
	for _, tc := range []struct {
		field string
		want  float64
	}{{"BOOK_VALUE_PER_SHARE", 17.83774}, {"EARNINGS_PER_SHARE_BASIC", .9154}, {"TOTAL_SHARES_OUTSTANDING", 655543068.8}} {
		points := readRestated(t, f, "TWSE:8926", field(tc.field, "2026-03-26"))
		if len(points) != 6 || points[2].date != "2022-12-30" || math.Abs(points[2].value/tc.want-1) > 1e-5 {
			t.Errorf("%s through 2026-03-26: %v, want %v on 2022-12-30", tc.field, points, tc.want)
		}
	}
	checkRestated(t, "before any share action", readRestated(t, f, "TWSE:8926", field("BOOK_VALUE_PER_SHARE", "2022-12-30")),
		[]restatedPoint{{"2021-09-30", 19.72779}, {"2022-09-30", 18.80448}}, 1.5e-5)

	// The capital leads the exchange's count of issued shares.
	checkRestated(t, "2884", readRestated(t, f, "TWSE:2884", field("BOOK_VALUE_PER_SHARE", "2026-12-24")), []restatedPoint{{"2026-03-31", 17.60456}, {"2026-06-30", 17.402}}, 1e-9)
}

// The ordinary shares' equity leaves out the preference share capital of its
// quarter, and the ratio of equity to assets does not. The amounts of common
// equity are TradingView's of TWSE:2887, read on 2026-12-31.
func TestPineCommonEquityLeavesOutPreferenceShares(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2887','台新新光金','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES
			('2887','2026-03-31',19,1000,'twse','test',1),('2887','2026-06-30',20,1000,'twse','test',1),('2887','2026-09-30',21,1000,'twse','test',1);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockBalanceSheet','2887',d::date,type,jsonb_build_object('date',d,'stock_id','2887','type',type,'value',value),1 FROM (VALUES
			('2026-03-31','Equity',599197547000),('2026-03-31','NoncontrollingInterests',481205000),('2026-03-31','OrdinaryShare',248663992000),
			('2026-03-31','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',1927518),('2026-03-31','TotalAssets',9064708955000),
			('2026-06-30','Equity',713610328000),('2026-06-30','NoncontrollingInterests',448199000),('2026-06-30','OrdinaryShare',248663992000),
			('2026-06-30','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',1927518),('2026-06-30','TotalAssets',9394799713000),
			('2026-09-30','Equity',718151162000),('2026-09-30','NoncontrollingInterests',469392000),('2026-09-30','OrdinaryShare',251150620000),
			('2026-09-30','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries',1927518),('2026-09-30','TotalAssets',9352853956000)) l(d,type,value);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
			('TaiwanStockShareholding','2887','2026-03-31','','{"NumberOfSharesIssued":24866399230}',1),
			('TaiwanStockShareholding','2887','2026-06-30','','{"NumberOfSharesIssued":24866399230}',1),
			('TaiwanStockShareholding','2887','2026-09-30','','{"NumberOfSharesIssued":25115061997}',1)`)
	field := func(name string) []restatedPoint {
		return readRestated(t, f, "TWSE:2887", "function=financial&period=FQ&field="+name+"&end=2026-12-24")
	}
	const june, september = 24866399000 - 1927518., 25115062000 - 1927518.
	ratio := []restatedPoint{{"2026-03-31", 598716.342 / 9064708.955}, {"2026-06-30", 713162.129 / 9394799.713}, {"2026-09-30", 717681.77 / 9352853.956}}
	checkRestated(t, "common equity without a record", field("COMMON_EQUITY_TOTAL"), []restatedPoint{{"2026-03-31", 598716342000}, {"2026-06-30", 713162129000}, {"2026-09-30", 717681770000}}, .01)
	checkRestated(t, "equity to assets", field("EQUITY_TO_ASSET"), ratio, 1e-15)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('MOPSPreferredCapital','2887','2026-03-31','preferred','{"type":"31103","value":13946680000,"unit":"TWD"}',1),
		('MOPSPreferredCapital','2887','2026-06-30','preferred','{"type":"31103","value":13946680000,"unit":"TWD"}',1),
		('MOPSPreferredCapital','2887','2026-09-30','preferred','{"type":"31103","value":13946680000,"unit":"TWD"}',1)`)
	checkRestated(t, "common equity", field("COMMON_EQUITY_TOTAL"), []restatedPoint{{"2026-03-31", 584769662000}, {"2026-06-30", 699215449000}, {"2026-09-30", 703735090000}}, .01)
	checkRestated(t, "book value", field("BOOK_VALUE_PER_SHARE"), []restatedPoint{{"2026-03-31", 584769662000 / june}, {"2026-06-30", 699215449000 / june}, {"2026-09-30", 703735090000 / september}}, 2e-5)
	checkRestated(t, "equity to assets with preference shares", field("EQUITY_TO_ASSET"), ratio, 1e-15)
}

func TestPineCuratedIssuersReadEarlierQuartersFromTheProvider(t *testing.T) {
	f := recoverySetup(t)
	seedRestatement(t, f)
	for _, tc := range []struct {
		symbol, field string
		want          [2]float64
	}{
		{"TWSE:2330", "BOOK_VALUE_PER_SHARE", [2]float64{80.06131, 83.61954}},
		{"TWSE:2330", "EARNINGS_PER_SHARE_BASIC", [2]float64{6.0261, 6.4107}},
		{"TWSE:2317", "BOOK_VALUE_PER_SHARE", [2]float64{95.91194, 99.58926}},
		{"TWSE:2317", "EARNINGS_PER_SHARE_BASIC", [2]float64{2.6681, 3.2028}},
		{"TWSE:2317", "TOTAL_SHARES_OUTSTANDING", [2]float64{13861507922, 13861507922}},
		{"TPEX:6488", "BOOK_VALUE_PER_SHARE", [2]float64{108.93226, 104.84289}},
		{"TPEX:6488", "EARNINGS_PER_SHARE_BASIC", [2]float64{7.1333, 4.8717}},
	} {
		points := readRestated(t, f, tc.symbol, "function=financial&period=FQ&field="+tc.field+"&end=2026-12-24")
		checkRestated(t, tc.symbol+" "+tc.field, points, []restatedPoint{{"2021-09-30", tc.want[0]}, {"2021-12-30", tc.want[1]}}, 1e-9)
	}
	// A quarter of their filings without a curated value has none.
	for symbol, first := range map[string]string{"TWSE:2317": "2022-03-31", "TPEX:6488": "2022-03-31"} {
		for _, field := range []string{"BOOK_VALUE_PER_SHARE", "COMMON_EQUITY_TOTAL", "TOTAL_SHARES_OUTSTANDING", "EARNINGS_PER_SHARE_BASIC"} {
			if got := pineFirstPerShareQuarter(symbol, field); got != first {
				t.Errorf("%s %s reads the provider before %q, want %s", symbol, field, got, first)
			}
		}
	}
	for field, first := range map[string]string{"BOOK_VALUE_PER_SHARE": "2024-12-31", "EARNINGS_PER_SHARE_BASIC": "2022-03-31",
		"TOTAL_SHARES_OUTSTANDING": "2021-09-30", "COMMON_EQUITY_TOTAL": ""} {
		if got := pineFirstPerShareQuarter("TWSE:2330", field); got != first {
			t.Errorf("TSMC's %s reads the provider before %q, want %q", field, got, first)
		}
	}
}

func TestPineNetDividendsAreRestatedForRightsIssues(t *testing.T) {
	f := recoverySetup(t)
	seedRestatement(t, f)
	none := math.NaN()
	for symbol, want := range map[string][]restatedPoint{
		"TWSE:8926": {{"2025-07-01", 2.0382893365}, {"2026-07-02", none}},
		// The stock dividend of the typhoon day took effect on the payout's day.
		"TWSE:2884": {{"2024-07-26", 1.1647665061}, {"2025-07-22", 1.1881008399}},
		// A stock dividend and a rights issue of the payout's own day.
		"TWSE:2614": {{"2026-10-06", .3478080088}},
		// A capital reduction to 400 shares of a thousand, which pays 6 TWD
		// for one.
		"TWSE:2603": {{"2022-06-29", 45}, {"2022-09-19", 15}},
	} {
		checkRestated(t, symbol, readRestated(t, f, symbol, "function=dividends&field=net&end=2026-12-24"), want, 6e-11)
	}
	checkRestated(t, "8926 before the rights issue", readRestated(t, f, "TWSE:8926", "function=dividends&field=net&end=2026-03-26"),
		[]restatedPoint{{"2025-07-01", none}}, 0)
}

func TestPineRightsRatio(t *testing.T) {
	for _, tc := range []struct{ free, paid, issue, before, want float64 }{
		{0, .10954672305, 32.73, 46.6, 1.03027568}, // 8926, 2026-03-27
		{.08, .30556282065, 12.8, 19.1, 1.1500593}, // 2614, 2026-10-06
		{.05, 0, 0, 0, 1.05},                       // 2881, 2024-09-09
		{0, .01965701269, 17.65, 16.85, 1},         // 2887, 2022-06-28: above the market
		{.04, .02, 60, 54, 1.04},                   // rights above the market beside a stock dividend
		{0, .0420312292, 20, 0, 1},                 // no close before the day
	} {
		if got := pineRightsRatio(tc.free, tc.paid, tc.issue, tc.before); math.Abs(got-tc.want) > 5e-7 {
			t.Errorf("%+v: %v", tc, got)
		}
	}
}

func TestPinePeriodShares(t *testing.T) {
	for _, tc := range []struct {
		capital, par, issued, held float64
		thousands, reducing        bool
		want                       float64
	}{
		{161920000000, 10, 16174000000, 0, false, false, 16192000000},      // 2884: new shares not registered yet
		{15915070000, 10, 1591506977, 7794085, false, false, 1583712892},   // 2454: the exact count less the subsidiaries'
		{138629906000, 10, 13862990609, 1483078, true, false, 13861507922}, // 2317
		{5160000000, 2.5, 2064000000, 0, false, false, 2064000000},         // a par value of 2.5
		{778921000, 10, 61492073, 0, false, false, 77892000},               // 3466: a private placement
		{400000000, 10, 4000000, 0, false, false, 40000000},                // 4572 in 2025: a digit is missing in the count
		{130115000, 10, 43371502, 0, false, true, 43371502},                // 3064 at the end of 2023: the reduced shares trade from January
		{130115000, 10, 43371502, 0, false, false, 13012000},               // and in June 2024: the exchange still counts the old ones
		{0, 10, 1000500, 500, false, false, 1000000},                       // no capital line
		{20767000, 0, 711833575, 0, false, false, 711833575},               // 4157: a capital in another currency
		{5890486000, 10, 0, 0, false, false, 0},                            // no count of issued shares
	} {
		if got := pinePeriodShares(tc.capital, tc.par, tc.issued, tc.held, tc.thousands, tc.reducing); got != tc.want {
			t.Errorf("%+v: %v", tc, got)
		}
	}
}

func TestPineParValueComesFromMostQuarters(t *testing.T) {
	quarters := []string{"2023-12-29", "2024-03-29", "2024-06-28", "2024-09-30", "2024-12-31", "2025-03-31", "2025-06-30"}
	series := func(values ...float64) map[string]float64 {
		out := map[string]float64{}
		for i, value := range values {
			out[quarters[i]] = value
		}
		return out
	}
	// 5314: twenty new shares for one on 2025-03-31, and a capital reduction
	// that its balance sheet knew a quarter before the exchange.
	par := pineParOf(series(60e6, 60e6, 30e6, 30e6, 30e6, 30e6, 30e6), series(6e6, 6e6, 6e6, 3e6, 3e6, 60e6, 60e6), map[string]float64{"2025-03-31": 20})
	if par.first != 10 || par.at("2025-03-30") != 10 || par.at("2025-03-31") != .5 || par.before("2026-08-14") != .5 {
		t.Errorf("a split of twenty: %+v", par)
	}
	// 8070: NT$1 as far back as its statements go, and NT$10 before.
	if par := pineParOf(series(9e8, 9e8, 9.5e8), series(9e8, 9e8, 9e8), nil); par.first != 1 || par.before("2024-05-01") != 1 || par.before("2013-07-29") != 10 {
		t.Errorf("a par value of 1: %+v", par)
	}
	// 4157: no par value fits, so its stock dividends count as of NT$10.
	if par := pineParOf(series(2.0767e7, 2.0767e7), series(7.118e8, 7.118e8), nil); par.first != 0 || par.at("2026-01-01") != 0 || par.before("2026-01-01") != 10 {
		t.Errorf("a capital in another currency: %+v", par)
	}
}

// Every payout of 5904 and 8926 from 2022, to TradingView's tenth decimal: a
// split of ten carries 0.100000001, the single-precision 0.1 in nine digits.
func TestPineNetDividendsCarryNineDigitFactors(t *testing.T) {
	for _, tc := range []struct {
		ratios map[string]float64
		payout []pineEventPoint
		want   []float64
	}{
		{map[string]float64{"2022-07-20": 1.01, "2023-07-07": 1.01, "2024-06-21": 1.01, "2025-07-15": 1.01, "2026-08-10": 10},
			[]pineEventPoint{pineDividendPoint(t, "2022-07-20", 11), pineDividendPoint(t, "2023-07-07", 23.8999996), pineDividendPoint(t, "2024-06-21", 21),
				pineDividendPoint(t, "2025-07-15", 23), pineDividendPoint(t, "2026-07-16", 25.5)},
			[]float64{1.0570784027, 2.3197104597, 2.0586217372, 2.2772277527, 2.5500000255}},
		{map[string]float64{"2023-04-19": 1.05004846, "2023-07-21": 1.059841069, "2026-03-27": 1.03027568},
			[]pineEventPoint{pineDividendPoint(t, "2022-07-13", 1.75), pineDividendPoint(t, "2023-07-21", .897616029), pineDividendPoint(t, "2024-07-01", 1.92999995)},
			[]float64{1.5262816307, .822046828, 1.8732850023}},
	} {
		pineNetDividends(tc.payout, tc.ratios)
		for i, want := range tc.want {
			if got := tc.payout[i].Value; got == nil || math.Abs(*got-want) > 6e-11 {
				t.Errorf("payout %d: %v, want %v", i, pineValueText(got), want)
			}
		}
	}
}

// withRestatedEarnings reports whether an answer only refines an archived one
// of an issuer without curated statements: basic earnings per share of a
// quarter to four decimals, on the same days, each within the cent of the
// report's amount that it rounds to.
func withRestatedEarnings(result, prior pineBalanceQuery) bool {
	if result.Field != "EARNINGS_PER_SHARE_BASIC" || result.Period != "FQ" || result.Status != 200 || prior.Status != 200 {
		return false
	}
	read := func(body map[string]any) (points []pineEventPoint) {
		raw, _ := json.Marshal(body["items"])
		_ = json.Unmarshal(raw, &points)
		return points
	}
	current, archived := read(result.Body), read(prior.Body)
	if len(current) != len(archived) || len(current) == 0 {
		return false
	}
	for i, point := range current {
		if point.Time != archived[i].Time || point.Value == nil || archived[i].Value == nil || math.Abs(*point.Value-*archived[i].Value) > .01+1e-9 {
			return false
		}
	}
	return result.Body["unit"] == prior.Body["unit"]
}
