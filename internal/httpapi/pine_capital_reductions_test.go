package httpapi

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
)

// The reductions are the exchange's, with the counts of issued shares and the
// closes of the site's records. The factors are TradingView's, read on
// 2026-12-27 from its daily charts.
func seedReductions(t *testing.T, f *recoveryFixture) {
	t.Helper()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES
		('2603','長榮','twse','stock'),('1810','和成','twse','stock'),('2323','中環','twse','stock'),('6541','泰福-KY','twse','stock'),
		('3321','同泰','twse','stock'),('3085','新零售','tpex','stock'),('4806','桂田文創','tpex','stock'),('5314','世紀*','tpex','stock'),('8101','華冠','twse','stock'),('9999','測試','twse','stock');
		INSERT INTO calendar(market,date,is_open,source)
		SELECT 'all',d::date,extract(isodow FROM d)<6,'test' FROM generate_series('2021-08-02'::date,'2026-12-31'::date,'1 day') d ON CONFLICT DO NOTHING;
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		SELECT s,d::date,c,1000,CASE WHEN s IN ('3085','4806','5314') THEN 'tpex' ELSE 'twse' END,'test',1 FROM (VALUES
		 ('2603','2022-03-31',135),('2603','2022-06-30',84.7),('2603','2022-09-06',80.8),('2603','2022-09-19',169),('2603','2022-09-30',150),('1810','2022-10-12',10.1),('1810','2022-10-21',10.3),
		 ('2323','2022-10-13',6.53),('2323','2022-10-24',6.46),('6541','2023-03-01',37.2),('6541','2023-03-13',100.5),('3321','2023-08-23',6.52),('3321','2023-08-31',14.25),
		 ('3085','2023-02-01',11),('3085','2023-02-13',22.1),('4806','2026-03-31',10.5),('4806','2026-06-30',10),('4806','2026-09-22',10.4),('4806','2026-10-02',13.4),
		 ('8101','2024-08-21',1.9),('8101','2024-11-19',10.45),
		 ('5314','2022-11-23',4.78),('5314','2022-12-02',19.9),('5314','2025-03-30',1390),('5314','2025-09-30',138),('5314','2026-08-13',61.3),('5314','2026-08-14',14),
		 ('9999','2022-10-12',10.1),('9999','2022-10-21',10.3)) p(s,d,c)`)
	for _, row := range []struct {
		symbol, date, reason string
		before, after        float64
	}{
		{"2603", "2022-09-19", "Cash refund", 80.8, 187},
		{"1810", "2022-10-21", "Cash refund", 10.1, 10.12},
		{"9999", "2022-10-21", "Cash refund", 10.1, 10.12},
		{"2323", "2022-10-24", "Cash refund", 6.53, 6.2},
		{"6541", "2023-03-13", "Making up losses", 37.2, 111.51},
		{"3321", "2023-08-31", "Making up losses", 6.52, 15.15},
		{"3085", "2023-02-13", "彌補虧損", 11, 22},
		{"4806", "2026-10-02", "彌補虧損", 10.4, 14.87},
		{"5314", "2022-12-02", "彌補虧損", 4.78, 19.51},
		{"8101", "2024-11-19", "Making up losses", 1.9, 9.5},
	} {
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES('TaiwanStockCapitalReductionReferencePrice',$1,$2::date,'',
			jsonb_build_object('ReasonforCapitalReduction',$3::text,'ClosingPriceonTheLastTradingDay',$4::numeric,'PostReductionReferencePrice',$5::numeric),1)`,
			row.symbol, row.date, row.reason, row.before, row.after)
	}
	for _, row := range []struct {
		symbol, date string
		issued       int64
	}{
		{"2603", "2022-03-31", 5290847369}, {"2603", "2022-06-30", 5291050204}, {"2603", "2022-09-19", 5291050204}, {"2603", "2022-09-20", 2116420082}, {"2603", "2022-09-30", 2116420082},
		// 1810 and 9999 were counted seven months late, or never.
		{"1810", "2022-10-20", 369853610}, {"1810", "2023-05-11", 369853610}, {"1810", "2023-05-12", 303279960}, {"9999", "2022-10-20", 369853610},
		{"2323", "2022-10-20", 1158881200}, {"2323", "2022-10-21", 1089348328},
		// The count of 6541 changed for new shares too: 2.99579 is not the ratio.
		{"6541", "2023-03-09", 352500701}, {"6541", "2023-03-10", 117665367},
		{"3321", "2023-08-29", 156144825}, {"3321", "2023-08-30", 67159793},
		// Counted two months before it traded again, and new shares since.
		{"8101", "2024-09-12", 72831078}, {"8101", "2024-09-13", 14566216}, {"8101", "2024-10-24", 22666216}, {"8101", "2024-11-20", 26666216},
		{"3085", "2023-02-08", 30000000}, {"3085", "2023-02-09", 15000000},
		{"4806", "2026-03-31", 99947092}, {"4806", "2026-06-30", 99947092}, {"4806", "2026-09-22", 99947092}, {"4806", "2026-09-28", 99947092}, {"4806", "2026-09-29", 69924107}, {"4806", "2026-09-30", 69924107},
		{"5314", "2022-11-30", 60000000}, {"5314", "2022-12-01", 14700000}, {"5314", "2025-03-28", 294000000}, {"5314", "2025-09-30", 292000000},
	} {
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			VALUES('TaiwanStockShareholding',$1,$2::date,'',jsonb_build_object('NumberOfSharesIssued',$3::bigint),1)`, row.symbol, row.date, row.issued)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		('TaiwanStockDividend','2323','2022-10-20','c','{"CashEarningsDistribution":0,"CashStatutorySurplus":0.1,"CashExDividendTradingDate":"2022-10-14","AnnouncementDate":"2022-09-21"}',1),
		('TaiwanStockSplitPrice','5314','2025-03-31','','{"before_price":1390,"after_price":69.5}',1),
		('TaiwanStockDividend','5314','2026-08-20','s','{"StockEarningsDistribution":1.5785146805,"StockExDividendTradingDate":"2026-08-14","AnnouncementDate":"2026-08-03"}',1),
		('TaiwanStockBalanceSheet','5314','2025-09-30','OrdinaryShare','{"date":"2025-09-30","stock_id":"5314","type":"OrdinaryShare","value":146000000}',1)`)
	for _, dataset := range []string{"TaiwanStockSplitPrice", "TaiwanStockParValueChange", "TaiwanStockDividendResult"} {
		f.sql(t, `INSERT INTO coverage(symbol,dataset,start_date,end_date,source,status,rows) VALUES('',$1,'2021-08-01','2026-12-31','finmind','fetched',1)`, dataset)
	}
}

func TestPineCapitalReductionsRestatePrices(t *testing.T) {
	f := recoverySetup(t)
	seedReductions(t, f)
	type factor struct {
		date        string
		price, cash float64
	}
	for _, tc := range []struct {
		symbol, mode, end string
		status            int
		want              []factor
	}{
		{"TWSE:2603", "default", "2026-12-24", 200, []factor{{"2022-09-19", 2.5, 0}}},
		{"TWSE:2603", "splits", "2026-12-24", 200, []factor{{"2022-09-19", 2.5, 0}}},
		// 78.45378666 of TradingView's dividend basis is 80.8 times these, and
		// the later cash dividends.
		{"TWSE:2603", "dividends", "2026-12-24", 200, []factor{{"2022-09-19", 2.5 * .92574257, .92574257}}},
		// The suspension knows nothing of the reduction, and its last day
		// before the exchange counts the shares has the reference price.
		{"TWSE:2603", "default", "2022-09-18", 200, nil},
		{"TWSE:2603", "dividends", "2022-09-18", 200, nil},
		{"TWSE:2603", "default", "2022-09-19", 200, []factor{{"2022-09-19", 2.50007, 0}}},
		{"TWSE:2603", "default", "2022-09-20", 200, []factor{{"2022-09-19", 2.5, 0}}},
		// A cent of 10.12 leaves the ratio open between .77 and .83.
		{"TWSE:1810", "default", "2023-05-11", 200, nil},
		{"TWSE:1810", "splits", "2023-05-11", 422, nil},
		{"TWSE:1810", "default", "2023-05-12", 200, []factor{{"2022-10-21", 1.21951, 0}}},
		{"TWSE:9999", "default", "2026-12-24", 200, nil},
		{"TWSE:9999", "dividends", "2026-12-24", 422, nil},
		// A cash dividend of the suspension is in the reference price.
		{"TWSE:2323", "default", "2026-12-24", 200, []factor{{"2022-10-24", 1.06383, 0}}},
		{"TWSE:2323", "dividends", "2026-12-24", 200, []factor{{"2022-10-24", 1.06383 * .89280245, .89280245}}},
		{"TWSE:6541", "default", "2026-12-24", 200, []factor{{"2023-03-13", 2.99772, 0}}},
		{"TPEX:3085", "default", "2026-12-24", 200, []factor{{"2023-02-13", 2, 0}}},
		{"TWSE:8101", "default", "2024-11-18", 200, nil},
		{"TWSE:8101", "default", "2026-12-24", 200, []factor{{"2024-11-19", 5, 0}}},
		{"TPEX:4806", "default", "2026-10-01", 200, nil},
		{"TPEX:4806", "default", "2026-12-24", 200, []factor{{"2026-10-02", 1.42937, 0}}},
		// A registered reduction keeps its ratio of the exchange's notice.
		{"TWSE:3321", "default", "2023-09-29", 200, []factor{{"2023-08-31", 1000 / 430.1121923, 0}}},
		// 3.157 new shares of NT$0.5, after a split and a reduction.
		{"TPEX:5314", "default", "2026-08-13", 200, []factor{{"2022-12-02", 4.08163, 0}, {"2025-03-31", .05, 0}}},
		{"TPEX:5314", "default", "2026-12-24", 200, []factor{{"2022-12-02", 4.08163, 0}, {"2025-03-31", .05, 0}, {"2026-08-14", .240556, 0}}},
	} {
		path := fmt.Sprintf("/pine-adjustments/%s?mode=%s&from=2021-08-02&end=%s", tc.symbol, tc.mode, tc.end)
		status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if status != tc.status {
			t.Errorf("%s: %d %v", path, status, out)
			continue
		}
		items, _ := out["items"].([]any)
		if status == 200 && len(items) != len(tc.want) {
			t.Errorf("%s: %v, want %v", path, items, tc.want)
			continue
		}
		for i, want := range tc.want {
			item := items[i].(map[string]any)
			cash, _ := item["cash_price"].(float64)
			shares := want.price
			if want.cash > 0 {
				shares /= want.cash
			}
			if item["date"] != want.date || math.Abs(item["price"].(float64)/want.price-1) > 1e-9 ||
				math.Abs(item["volume"].(float64)*shares-1) > 1e-9 || math.Abs(cash-want.cash) > 1e-9 {
				t.Errorf("%s: %v, want %v", path, item, want)
			}
		}
	}
	for path, want := range map[string]bool{
		"/instruments/2603?date=2022-09-18": false,
		"/instruments/2603?date=2022-09-19": true,
	} {
		if status, out := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil); status != 200 || out["pine_split_history"] != want {
			t.Errorf("%s: %d %v", path, status, out["pine_split_history"])
		}
	}
}

func TestPineCapitalReductionsAreSplitsAndCash(t *testing.T) {
	f := recoverySetup(t)
	seedReductions(t, f)
	for _, tc := range []struct {
		symbol, query string
		want          []restatedPoint
	}{
		// The first day of the suspension, once the reduced shares trade.
		{"TWSE:2603", "function=splits&field=numerator&end=2022-09-18", nil},
		{"TWSE:2603", "function=splits&field=numerator&end=2026-12-24", []restatedPoint{{"2022-09-07", 2}}},
		{"TWSE:2603", "function=splits&field=denominator&end=2026-12-24", []restatedPoint{{"2022-09-07", 5}}},
		{"TWSE:2603", "function=dividends&field=gross&end=2022-09-18", nil},
		{"TWSE:2603", "function=dividends&field=gross&end=2026-12-24", []restatedPoint{{"2022-09-07", 6}}},
		{"TWSE:2603", "function=dividends&field=net&end=2026-12-24", []restatedPoint{{"2022-09-07", 15}}},
		// .6 paid back and .1 of dividends, in single precision each.
		{"TWSE:2323", "function=dividends&field=gross&end=2026-12-24", []restatedPoint{{"2022-10-14", .700000025}}},
		{"TWSE:3321", "function=splits&field=numerator&end=2023-09-29", []restatedPoint{{"2020-11-24", 1043}, {"2023-08-24", 43}}},
		// A reduction to make up losses pays nothing.
		{"TPEX:3085", "function=splits&field=denominator&end=2026-12-24", []restatedPoint{{"2023-02-02", 2}}},
		{"TPEX:3085", "function=dividends&field=gross&end=2026-12-24", nil},
		{"TPEX:5314", "function=splits&field=numerator&end=2026-12-24", []restatedPoint{{"2022-11-24", 49}, {"2025-03-31", 20}, {"2026-08-14", 4157}}},
		{"TPEX:5314", "function=splits&field=denominator&end=2026-12-24", []restatedPoint{{"2022-11-24", 200}, {"2025-03-31", 1}, {"2026-08-14", 1000}}},
		{"TWSE:9999", "function=splits&field=numerator&end=2026-12-24", nil},
	} {
		checkRestated(t, tc.symbol+" "+tc.query, readRestated(t, f, tc.symbol, tc.query), tc.want, 1e-9)
	}
}

func TestPineCapitalReductionsRestatePerShareAmounts(t *testing.T) {
	f := recoverySetup(t)
	seedReductions(t, f)
	for _, row := range []struct {
		symbol, date            string
		parent, capital, income int64
		eps                     float64
	}{
		{"2603", "2022-03-31", 436725541000, 52910491000, 101359559000, 19.16},
		{"2603", "2022-06-30", 451315039000, 52910491000, 102293214000, 19.33},
		{"2603", "2022-09-30", 539404543000, 21164201000, 100698049000, 37.25},
		{"4806", "2026-03-31", 643214000, 999471000, -3553000, -.04},
		{"4806", "2026-06-30", 637258000, 999471000, -5949000, -.09},
		{"4806", "2026-09-30", 629908000, 699241000, -7349000, -.11},
	} {
		f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
			SELECT dataset,$1,$2::date,type,jsonb_build_object('date',$2::text,'stock_id',$1::text,'type',type,'value',value),1 FROM (VALUES
			 ('TaiwanStockBalanceSheet','Equity',$3::numeric),('TaiwanStockBalanceSheet','EquityAttributableToOwnersOfParent',$3),('TaiwanStockBalanceSheet','NoncontrollingInterests',0),
			 ('TaiwanStockBalanceSheet','OrdinaryShare',$4::numeric),('TaiwanStockBalanceSheet','CapitalStock',$4),
			 ('TaiwanStockFinancialStatements','EquityAttributableToOwnersOfParent',$5::numeric),('TaiwanStockFinancialStatements','EPS',$6::numeric)) l(dataset,type,value)`,
			row.symbol, row.date, row.parent, row.capital, row.income, row.eps)
	}
	field := func(name, end string) string { return "function=financial&period=FQ&field=" + name + "&end=" + end }
	for _, tc := range []struct {
		symbol, field, end string
		want               []restatedPoint
		within             float64
	}{
		{"TWSE:2603", "BOOK_VALUE_PER_SHARE", "2026-12-24", []restatedPoint{{"2022-03-31", 206.35111}, {"2022-06-30", 213.24459}, {"2022-09-30", 254.86649}}, 1.5e-5},
		{"TWSE:2603", "TOTAL_SHARES_OUTSTANDING", "2026-12-24", []restatedPoint{{"2022-03-31", 2116419600}, {"2022-06-30", 2116419600}, {"2022-09-30", 2116420000}}, 100},
		{"TWSE:2603", "EARNINGS_PER_SHARE_BASIC", "2026-12-24", []restatedPoint{{"2022-03-31", 47.8920}, {"2022-06-30", 48.3331}, {"2022-09-30", 47.5794}}, 1e-9},
		{"TWSE:2603", "BOOK_VALUE_PER_SHARE", "2022-09-18", []restatedPoint{{"2022-03-31", 82.54044}, {"2022-06-30", 85.29784}}, 1.5e-5},
		{"TWSE:2603", "EARNINGS_PER_SHARE_BASIC", "2022-09-18", []restatedPoint{{"2022-03-31", 19.1568}, {"2022-06-30", 19.3333}}, 1e-9},
		// The balance sheet of 4806 has the reduced shares at the end of
		// September, two days before they trade, and its report of June counts
		// them. September plots on the last bar before the suspension.
		{"TPEX:4806", "BOOK_VALUE_PER_SHARE", "2026-12-24", []restatedPoint{{"2026-03-31", 9.19875}, {"2026-06-30", 9.11357}, {"2026-09-22", 9.00847}}, 2.5e-5},
		{"TPEX:4806", "EARNINGS_PER_SHARE_BASIC", "2026-12-24", []restatedPoint{{"2026-03-31", -.0508}, {"2026-06-30", -.0851}, {"2026-09-22", -.1051}}, 1e-9},
	} {
		checkRestated(t, tc.symbol+" "+tc.field+" through "+tc.end, readRestated(t, f, tc.symbol, field(tc.field, tc.end)), tc.want, tc.within)
	}
}

func TestPineReductionRatios(t *testing.T) {
	step := func(previous, issued float64) []pineIssuedStep {
		return []pineIssuedStep{{"2022-01-03", previous, issued}}
	}
	for name, tc := range map[string]struct {
		notice pineReductionNotice
		steps  []pineIssuedStep
		want   float64
	}{
		"2603 by its shares":                     {pineReductionNotice{80.8, 187, 10, 0, false}, step(5291050204, 2116420082), 2.5},
		"3095, six digits":                       {pineReductionNotice{2.77, 30.27, 0, 0, true}, step(109276321, 10000000), 10.9276},
		"3321":                                   {pineReductionNotice{6.52, 15.15, 0, 0, false}, step(156144825, 67159793), 2.32497},
		"1806 below its par value":               {pineReductionNotice{9.22, 9.13, 10, 0, false}, step(433782078, 390403870), 1.11111},
		"3356 with a cash dividend":              {pineReductionNotice{62.1, 65.28, 10, 2.9, false}, step(1000000, 890000), 1.1236},
		"3356 without it":                        {pineReductionNotice{62.1, 65.28, 10, 0, false}, step(1000000, 890000), 1.06113},
		"1316, a count of another change too":    {pineReductionNotice{11.6, 12.57, 0, 0, false}, step(239796739, 221348259), 1.08405},
		"4530, the same":                         {pineReductionNotice{12.3, 31.32, 0, 0, true}, step(1000000, 349780), 2.54634},
		"2431 before the count":                  {pineReductionNotice{7.91, 10.87, 0, 0, false}, nil, 1.37484},
		"1810 before the count":                  {pineReductionNotice{10.1, 10.12, 10, 0, false}, nil, 0},
		"a reference price below the last close": {pineReductionNotice{20, 19, 0, 0, false}, nil, 0},
		"no last close":                          {pineReductionNotice{0, 19, 0, 0, false}, step(2, 1), 0},
	} {
		got, _ := tc.notice.retained(tc.steps)
		if got > 0 {
			got = pineCapitalReduction{Retained: got}.priceFactor()
		}
		if math.Abs(got-tc.want) > 1e-9 {
			t.Errorf("%s: %v, want %v", name, got, tc.want)
		}
	}
}

// Every reduction since August 2021, against TradingView's chart.
func TestPineReductionRatiosAgreeWithTradingView(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/pine-tv-taiwan-capital-reductions-20261227.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Rows []struct {
			Symbol, Date               string
			Cash                       bool
			Close, Reference, Dividend float64
			Counts                     [][3]any
			Factor                     float64 `json:"tv_factor"`
			Split                      string  `json:"tv_split"`
			Gross                      float64 `json:"tv_gross"`
		}
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	compared, equal, paid := 0, 0, 0
	for _, row := range fixture.Rows {
		notice := pineReductionNotice{before: row.Close, after: row.Reference, cash: row.Dividend, rounded: strings.HasPrefix(row.Symbol, "TPEX")}
		if row.Cash {
			notice.par = 10
		}
		steps := []pineIssuedStep{}
		for _, count := range row.Counts {
			steps = append(steps, pineIssuedStep{count[0].(string), count[1].(float64), count[2].(float64)})
		}
		retained, _ := notice.retained(steps)
		if retained == 0 {
			t.Errorf("%s on %s: no ratio", row.Symbol, row.Date)
			continue
		}
		if row.Factor == 0 {
			continue
		}
		compared++
		reduction := pineCapitalReduction{Retained: retained, Refund: notice.par * (1 - retained), Cash: row.Dividend}
		apart := math.Abs(reduction.priceFactor()/row.Factor - 1)
		if apart < 2e-6 {
			equal++
		}
		// The cash follows the ratio: 3704 pays 1.0175 on TradingView, 1.0155 here.
		if apart > 5e-4 || math.Abs(reduction.paid()-row.Gross) > .002 {
			t.Errorf("%s on %s: %v and %v TWD, want %v and %v", row.Symbol, row.Date, reduction.priceFactor(), reduction.paid(), row.Factor, row.Gross)
		}
		if row.Gross > 0 {
			paid++
		}
	}
	if len(fixture.Rows) != 218 || compared != 212 || equal < 190 || paid == 0 {
		t.Errorf("%d reductions, %d compared, %d equal, %d paid", len(fixture.Rows), compared, equal, paid)
	}
	t.Logf("%d compared, %d equal, %d with cash", compared, equal, paid)
}

// The exchange's list of reductions leaves out 8101's of 2024: a migration has
// it, once, where the site has the prices, and the provider's own record of the
// day stands.
func TestReductionOf8101IsRecorded(t *testing.T) {
	f := recoverySetup(t)
	script, err := os.ReadFile("../store/migrations/089_reduction_8101.sql")
	if err != nil {
		t.Fatal(err)
	}
	count := func() (n int, reference float64) {
		t.Helper()
		if err := f.app.S.DB.QueryRow(t.Context(), `SELECT count(*),COALESCE(max((payload->>'PostReductionReferencePrice')::float8),0) FROM dataset_records
			WHERE dataset='TaiwanStockCapitalReductionReferencePrice' AND symbol='8101' AND date='2024-11-19'`).Scan(&n, &reference); err != nil {
			t.Fatal(err)
		}
		return n, reference
	}
	f.sql(t, string(script))
	if n, _ := count(); n != 0 {
		t.Fatalf("%d records without the prices", n)
	}
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('8101','華冠','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision) VALUES('8101','2024-11-19',10.45,1000,'twse','test',1)`)
	f.sql(t, string(script))
	f.sql(t, string(script))
	if n, reference := count(); n != 1 || reference != 9.5 {
		t.Fatalf("%d records, reference price %v", n, reference)
	}
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{PostReductionReferencePrice}','9.51') WHERE symbol='8101'`)
	f.sql(t, string(script))
	if n, reference := count(); n != 1 || reference != 9.51 {
		t.Fatalf("the provider's record is gone: %d, %v", n, reference)
	}
}
