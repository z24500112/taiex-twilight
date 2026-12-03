package httpapi

import (
	"encoding/csv"
	"os"
	"strconv"
	"testing"
	"time"

	"twstock/internal/realtime"
)

func TestPineCashFlowDurationsAndPublishedYTD(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('7777','六月年結','tpex','stock');
	  WITH filings(day,months,ending,amount,available,kind,currency) AS (VALUES
	    ('2020-09-30',3,6,10,'2020-10-25','q1','TWD'),
	    ('2020-12-31',6,6,50,'2021-06-15','h1','TWD'),
	    ('2021-03-31',9,6,75,'2021-05-15','nine','TWD'),
	    ('2021-06-30',12,6,90,'2021-08-15','fy','TWD'),
	    ('2021-06-30',3,6,16,'2021-08-25','q4','TWD'),
	    ('2021-06-30',6,6,41,'2021-08-26','h2','TWD'),
	    ('2021-09-30',3,6,-6,'2021-10-20','q1','TWD'),
	    ('2021-09-30',12,6,88,'2021-10-27','ttm','TWD'),
	    ('2021-12-31',6,12,80,'2022-01-20','new_calendar','TWD'),
	    ('2022-03-31',3,6,900,'2022-04-20','bad_currency','USD'),
	    ('2022-06-30',0,6,4000,'2022-07-20','no_duration','TWD'),
	    ('2022-09-30',3,0,3000,'2022-10-20','missing_calendar','TWD')
	  ), inserted AS (
	    INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
	    SELECT 'TaiwanStockCashFlowsStatement','7777',day::date,k||kind,jsonb_build_object('type',k,'value',amount*factor),1
	    FROM filings CROSS JOIN (VALUES ('CashFlowsFromOperatingActivities',1),('CashProvidedByInvestingActivities',-2),
	      ('CashFlowsProvidedFromFinancingActivities',3)) AS m(k,factor) RETURNING *
	  )
	  INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
	  SELECT r.dataset,r.symbol,r.date,r.record_key,available::date,available::date,'https://mops.twse.com.tw/',
	    jsonb_strip_nulls(jsonb_build_object('fiscal_year_end_month',nullif(ending,0),'period_months',nullif(months,0),'currency',currency)),r.revision
	  FROM inserted r JOIN filings ON r.date=day::date AND r.record_key=r.payload->>'type'||kind;
	  INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
	    SELECT DISTINCT symbol,date+1,10,10,100,'tpex','fixture',1 FROM dataset_records WHERE symbol='7777'`)
	check := func(field, period, cutoff string, expected ...float64) {
		t.Helper()
		code, response := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/TPEX:7777?function=financial&field="+field+"&period="+period+"&end="+cutoff, nil)
		if code != 200 || response["unit"] != "TWD" || response["dataset"] != "TaiwanStockCashFlowsStatement" {
			t.Fatalf("%s %s: %d %#v", field, period, code, response)
		}
		items := response["items"].([]any)
		if len(items) != len(expected) {
			t.Fatalf("%s %s as of %s: %#v", field, period, cutoff, items)
		}
		for i, want := range expected {
			if got := items[i].(map[string]any)["value"]; got != want {
				t.Fatalf("%s %s as of %s: item %d = %v, want %v", field, period, cutoff, i, got, want)
			}
		}
	}
	const op = "CASH_F_OPERATING_ACTIVITIES"
	check(op, "FQ", "2021-06-14", 10) // Nine-month statement is public. Half-year statement is not.
	check(op, "FQ", "2021-06-16", 10, 40, 25)
	check(op, "FQ", "2021-08-24", 10, 40, 25, 15)
	check(op, "FQ", "2022-12-31", 10, 40, 25, 16, -6)
	// The issuer reports the quarters within each half: its FH is na, as for
	// TSMC in TradingView (v6 financial probes of 2026-12-03).
	check(op, "FH", "2021-08-24")
	check(op, "FH", "2021-08-27")
	check(op, "FY", "2021-08-27", 90)
	check(op, "TTM", "2021-10-24", 90, 75)
	check(op, "TTM", "2021-10-27", 90, 88)
	check("CASH_F_INVESTING_ACTIVITIES", "FQ", "2021-06-16", -20, -80, -50)
	check("CASH_F_FINANCING_ACTIVITIES", "FY", "2021-08-27", 270)
	f.sql(t, `UPDATE research_publications SET evidence=evidence||'{"fiscal_year_end_month":"unknown"}'
	  WHERE symbol='7777' AND record_key LIKE '%missing_calendar';
	  UPDATE research_publications SET evidence=evidence||'{"period_months":"unknown"}'
	  WHERE symbol='7777' AND record_key LIKE '%no_duration'`)
	check(op, "FQ", "2022-12-31", 10, 40, 25, 16, -6)
}

func TestPineCashFlowTSMCFiledPeriods(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('2330','台積電','twse','stock')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockCashFlowsStatement', f.symbol, f.period, amounts.key,
		       jsonb_build_object('stock_id',f.symbol,'date',f.period,'type',amounts.key,'value',1000*amounts.value::numeric),1
		FROM jsonb_to_recordset($1::jsonb) AS f(symbol text,period date,cash_flow jsonb)
		CROSS JOIN LATERAL jsonb_each_text(f.cash_flow->'thousands_twd') amounts`, pineTSMCFilingsJSON)
	// The first bar of the next quarter identifies the boundary. The cash
	// flows were observed on the preceding trading bar in TradingView.
	// EDGAR acceptance dates are separate and use Taipei time.
	bars := []struct{ open, public string }{
		{"2022-01-03", "2022-02-25"}, {"2022-04-01", "2022-05-13"}, {"2022-07-01", "2022-08-12"},
		{"2022-10-03", "2022-11-14"}, {"2023-01-03", "2023-02-24"}, {"2023-04-06", "2023-05-12"},
		{"2023-07-03", "2023-08-14"}, {"2023-10-02", "2023-11-14"}, {"2024-01-02", "2024-02-29"},
		{"2024-04-01", "2024-05-15"}, {"2024-07-01", "2024-08-14"}, {"2024-10-01", "2024-11-14"},
		{"2025-01-02", "2025-02-27"}, {"2025-04-01", "2025-05-15"}, {"2025-07-01", "2025-08-14"},
		{"2025-10-01", "2025-11-14"}, {"2026-01-02", "2026-02-26"}, {"2026-04-01", "2026-05-15"},
		{"2026-07-01", "2026-08-14"}, {"2026-10-01", "2026-11-13"},
	}
	capture, err := os.Open("../../testdata/pine-tv-tsmc-cashflow-20261123.csv")
	if err != nil {
		t.Fatal(err)
	}
	defer capture.Close()
	native, err := csv.NewReader(capture).ReadAll()
	if err != nil || len(native) != 1262 {
		t.Fatalf("TradingView day bars: %d, %v", len(native)-1, err)
	}
	columns := make(map[string]int, len(native[0]))
	for i, column := range native[0] {
		columns[column] = i
	}
	closeBefore := make(map[string]string, len(native)-2)
	nativeRows := make(map[string][]string, len(native)-1)
	tradingDays := make([]string, 0, len(native)-1)
	for _, row := range native[1:] {
		stamp, err := strconv.ParseInt(row[0], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		date := time.Unix(stamp, 0).In(realtime.Taipei).Format(time.DateOnly)
		if len(tradingDays) > 0 {
			closeBefore[date] = tradingDays[len(tradingDays)-1]
		}
		tradingDays = append(tradingDays, date)
		nativeRows[date] = row
	}
	if closeBefore["2023-10-02"] != "2023-09-28" || closeBefore["2024-07-01"] != "2024-06-28" {
		t.Fatal("TradingView capture lost the holiday and weekend boundary cases")
	}
	f.sql(t, `INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		SELECT '2330',day::date,10,10,100,'twse','fixture',1 FROM unnest($1::text[]) d(day)`, tradingDays)
	const operating = "CASH_F_OPERATING_ACTIVITIES"
	cases := []struct {
		field    string
		plot     string
		fy2021   int64
		quarters []int64
	}{
		{operating, "o", 1_112_160_722, []int64{
			+378_199_317, 372_169_688, 338_849_429, 412_698_167, 486_881_904,
			385_244_745, 167_247_979, 294_645_276, 394_829_347, 436_311_108,
			377_668_210, 391_992_467, 620_205_283, 625_573_672, 497_064_085,
			426_829_081, 725_508_787, 698_976_265, 783_364_977, 919_775_483,
		}},
		{"CASH_F_INVESTING_ACTIVITIES", "i", -836_365_863, []int64{
			+-245_343_292, -288_073_791, -275_932_106, -284_390_325, -342_532_013,
			-272_231_795, -259_326_076, -242_243_223, -132_319_502, -159_806_991,
			-197_607_330, -195_509_921, -311_918_527, -290_192_426, -228_488_307,
			-259_752_617, -365_960_057, -356_853_756, -492_810_418, -266_785_736,
		}},
		{"CASH_F_FINANCING_ACTIVITIES", "f", 136_608_438, []int64{
			+82_284_018, -19_086_188, 19_080_454, -130_406_753, -69_831_545,
			-64_487_030, -26_588_885, -38_451_204, -75_367_133, -71_685_617,
			-90_244_583, -83_638_287, -100_732_423, -84_665_592, -119_700_601,
			-128_293_126, -107_685_373, -119_910_612, -184_653_221, -160_310_233,
		}},
	}
	type cashPoint struct {
		bar    string
		amount int64
	}
	nativeComparisons, amountDifferences := 0, 0
	compareNative := func(name string, points []cashPoint) {
		t.Helper()
		column, ok := columns[name+"New"]
		if !ok {
			t.Fatalf("Missing TradingView plot %sNew", name)
		}
		for _, point := range points {
			row := nativeRows[point.bar]
			if row == nil || row[column] == "" {
				t.Fatalf("%s: TradingView did not report a new value on %s", name, point.bar)
			}
			value, err := strconv.ParseFloat(row[column], 64)
			if err != nil {
				t.Fatal(err)
			}
			nativeComparisons++
			if value != float64(point.amount*1000) {
				amountDifferences++
			}
		}
	}
	check := func(field, period, end string, want []cashPoint) {
		t.Helper()
		path := "/pine-data/TWSE:2330?function=financial&field=" + field + "&period=" + period + "&end=" + end
		code, result := otpHTTP(t, f.client, f.srv.URL, "GET", path, nil)
		if code != 200 || result["dataset"] != "TaiwanStockCashFlowsStatement" || result["unit"] != "TWD" {
			t.Fatalf("%s: %d %v", path, code, result)
		}
		items := result["items"].([]any)
		if len(items) != len(want) {
			t.Fatalf("%s: got %v, want %d values", path, items, len(want))
		}
		for i, point := range want {
			stamp, err := time.Parse(time.RFC3339, point.bar+"T09:00:00+08:00")
			item := items[i].(map[string]any)
			if err != nil || item["time"] != float64(stamp.UnixMilli()) || item["value"] != float64(point.amount*1000) {
				t.Fatalf("%s: point %d got %v, want %s %d TWD", path, i, item, point.bar, point.amount*1000)
			}
		}
	}
	const cutoff = "2026-11-13"
	for _, metric := range cases {
		quarterly := make([]cashPoint, 0, len(bars))
		annual := []cashPoint{{closeBefore[bars[0].open], metric.fy2021}}
		trailing := append([]cashPoint(nil), annual...)
		for i, amount := range metric.quarters {
			bar := bars[i]
			day, err := time.Parse(time.DateOnly, bar.public)
			if err != nil {
				t.Fatal(err)
			}
			check(metric.field, "FQ", day.AddDate(0, 0, -1).Format(time.DateOnly), quarterly)
			quarterly = append(quarterly, cashPoint{closeBefore[bar.open], amount})
			check(metric.field, "FQ", bar.public, quarterly)
			if i >= 3 {
				rolling := cashPoint{closeBefore[bar.open], amount + metric.quarters[i-1] + metric.quarters[i-2] + metric.quarters[i-3]}
				trailing = append(trailing, rolling)
				if i%4 == 0 {
					annual = append(annual, rolling)
				}
			}
		}
		check(metric.field, "FH", cutoff, nil) // na for a quarterly reporter
		check(metric.field, "FY", cutoff, annual)
		check(metric.field, "TTM", cutoff, trailing)
		compareNative(metric.plot+"Q", quarterly)
		compareNative(metric.plot+"Y", annual)
		compareNative(metric.plot+"T", trailing)
		if metric.field == operating {
			// The revised June amount lacks supporting evidence. September TTM
			// can still be computed using both nine-month statements and FY 2025.
			f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{value}','1482341242001'),revision=2
				WHERE dataset='TaiwanStockCashFlowsStatement' AND symbol='2330' AND date='2026-06-30'
				  AND record_key='CashFlowsFromOperatingActivities'`)
			check(operating, "FQ", cutoff, quarterly[:len(quarterly)-2])
			trailing = append(trailing[:len(trailing)-2], cashPoint{closeBefore["2026-10-01"], 3_127_625_512})
			check(operating, "TTM", cutoff, trailing)
		}
	}
	if nativeComparisons != 129 {
		t.Fatalf("Compared %d of 129 cash-flow dates", nativeComparisons)
	}
	t.Logf("TradingView fiscal closing dates: %d matched, %d filed amounts differ", nativeComparisons, amountDifferences)
}
