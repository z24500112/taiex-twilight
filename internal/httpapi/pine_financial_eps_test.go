package httpapi

import (
	"testing"
	"time"
)

func TestPineTSMCFinancialEPSMatchesLocalStatementsAndCutoffs(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES('2330','TSMC','twse','stock');
		WITH reports(date,profit,eps) AS (VALUES
		  ('2024-03-31'::date,225484877000::bigint,8.70),('2024-06-30',247845528000,9.56),
		  ('2024-09-30',325257571000,12.55),('2024-12-31',374679727000,14.45),
		  ('2025-03-31',361564128000,13.95),('2025-06-30',398273102000,15.36),
		  ('2025-09-30',452301407000,17.44),('2025-12-31',505743990000,19.51),
		  ('2026-03-31',572479752000,22.08),('2026-06-30',706561938000,27.25),
		  ('2026-09-30',763064422000,29.43))
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockFinancialStatements','2330',date,metric,
		  jsonb_build_object('date',date,'stock_id','2330','type',metric,'value',amount),1
		FROM reports CROSS JOIN LATERAL (VALUES ('EquityAttributableToOwnersOfParent',profit),('EPS',eps)) c(metric,amount);
		INSERT INTO prices(symbol,date,close,volume,amount,market,source,revision)
		SELECT '2330',d::date,100,10,1000,'twse','fixture',1 FROM unnest(ARRAY[
		  '2024-03-29','2024-04-01','2024-06-28','2024-09-30','2024-12-31','2025-03-31','2025-06-30',
		  '2025-09-30','2025-12-31','2026-03-31','2026-06-30','2026-09-30']) d`)
	checkField := func(symbol, field, period, end, unit string, want []float64, latest string) {
		t.Helper()
		code, data := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+symbol+"?function=financial&field="+
			field+"&period="+period+"&end="+end, nil)
		items, ok := data["items"].([]any)
		if code != 200 || !ok || len(items) != len(want) || data["unit"] != unit {
			t.Fatalf("%s %s %s %s: %d %v", symbol, field, period, end, code, data)
		}
		for i, value := range want {
			if got := items[i].(map[string]any)["value"]; got != value {
				t.Fatalf("point %d got %v, want %v", i, got, value)
			}
		}
		if latest != "" {
			at, err := time.Parse(time.RFC3339, latest)
			if err != nil {
				t.Fatal(err)
			}
			if last := items[len(items)-1].(map[string]any); last["time"] != float64(at.UnixMilli()) {
				t.Fatalf("got %v, want fiscal anchor %s", last, latest)
			}
		}
	}
	check := func(symbol, field, period, end string, want []float64, latest string) {
		t.Helper()
		fieldID := "EARNINGS_PER_SHARE"
		if field != "" {
			fieldID += "_" + field
		}
		checkField(symbol, fieldID, period, end, "TWD/share", want, latest)
	}
	check("TWSE:2330", "BASIC", "FQ", "2024-05-14", nil, "")
	check("TWSE:2330", "BASIC", "FQ", "2024-05-15", []float64{8.6962}, "2024-03-29T12:00:00+08:00")
	check("TWSE_DLY:2330", "DILUTED", "FQ", "2024-05-15", []float64{8.696}, "2024-03-29T12:00:00+08:00")
	check("TWSE:2330", "DILUTED", "FY", "2025-02-26", nil, "")
	check("TWSE:2330", "DILUTED", "FY", "2025-02-27", []float64{45.2518}, "2024-12-31T13:00:00+08:00")
	check("TWSE:2330", "DILUTED", "FY", "2026-02-26", []float64{45.2518, 66.2494}, "2025-12-31T13:00:00+08:00")
	check("TWSE_DLY:2330", "BASIC", "FY", "2026-02-26", []float64{45.2518, 66.2552}, "2025-12-31T13:00:00+08:00")
	check("TWSE:2330", "BASIC", "FQ", "2026-11-13",
		[]float64{8.6962, 9.5586, 12.5456, 14.4516, 13.9456, 15.3606, 17.4441, 19.5023, 22.0781, 27.2482, 29.427},
		"2026-09-30T12:00:00+08:00")
	check("TWSE:2330", "DILUTED", "FQ", "2026-11-13",
		[]float64{8.696, 9.558, 12.5445, 14.4516, 13.9445, 15.3602, 17.4431, 19.5023, 22.0768, 27.247, 29.4256},
		"2026-09-30T12:00:00+08:00")
	basicTTM := []float64{45.252, 50.5014, 56.3034, 61.2019, 66.2526, 74.3851, 86.2727, 98.2557}
	dilutedTTM := []float64{45.2501, 50.4986, 56.3009, 61.1995, 66.2502, 74.3824, 86.2692, 98.2517}
	check("TWSE:2330", "BASIC", "TTM", "2025-02-26", nil, "")
	check("TWSE:2330", "BASIC", "TTM", "2025-02-27", basicTTM[:1], "2024-12-31T13:00:00+08:00")
	check("TWSE:2330", "BASIC", "TTM", "2026-11-13", basicTTM, "2026-09-30T12:00:00+08:00")
	check("TWSE:2330", "DILUTED", "TTM", "2026-11-12", dilutedTTM[:7], "2026-06-30T12:00:00+08:00")
	check("TWSE:2330", "DILUTED", "TTM", "2026-11-13", dilutedTTM, "2026-09-30T12:00:00+08:00")
	check("TWSE_DLY:2330", "", "TTM", "2026-11-13", dilutedTTM, "2026-09-30T12:00:00+08:00")
	checkField("TWSE_DLY:2330", "BASIC_SHARES_OUTSTANDING", "FQ", "2025-02-26", "shares",
		[]float64{25929267000, 25928972000, 25926018000}, "2024-09-30T12:00:00+08:00")
	checkField("TWSE:2330", "BASIC_SHARES_OUTSTANDING", "FQ", "2025-02-27", "shares",
		[]float64{25929267000, 25928972000, 25926018000, 25926452009.94189}, "2024-12-31T13:00:00+08:00")
	checkField("TWSE:2330", "DILUTED_SHARES_OUTSTANDING", "FY", "2026-02-26", "shares",
		[]float64{25929645000, 25930557000}, "2025-12-31T13:00:00+08:00")
	for _, field := range []string{"NET_INCOME", "DILUTED_NET_INCOME"} {
		checkField("TWSE:2330", field, "FQ", "2025-02-27", "TWD",
			[]float64{225484877000, 247845528000, 325257571000, 374679727000}, "2024-12-31T13:00:00+08:00")
	}

	f.sql(t, `UPDATE dataset_records SET payload=payload||'{"value":225484877001}'
		WHERE date='2024-03-31' AND record_key='EquityAttributableToOwnersOfParent'`)
	check("TWSE:2330", "BASIC", "FQ", "2024-05-15", nil, "")
	check("TWSE:2330", "BASIC", "FY", "2025-02-27", nil, "")
	check("TWSE:2330", "BASIC", "TTM", "2026-11-13", basicTTM[4:], "2026-09-30T12:00:00+08:00")
	checkField("TWSE:2330", "BASIC_SHARES_OUTSTANDING", "FQ", "2025-02-27", "shares",
		[]float64{25928972000, 25926018000}, "2024-09-30T12:00:00+08:00")
	f.sql(t, `DELETE FROM dataset_records WHERE date='2026-03-31' AND record_key='EquityAttributableToOwnersOfParent'`)
	check("TWSE:2330", "", "TTM", "2026-11-13", dilutedTTM[4:5], "2025-12-31T13:00:00+08:00")
}
