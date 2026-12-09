package httpapi

import (
	"encoding/json"
	"os"
	"testing"
)

func TestPineProfileShares(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/pine-site-taiwan-profile-capital-20261129-inputs.json")
	if err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,kind,market,listed_on) VALUES
		('2330','台積電','stock','twse','1994-09-05'), ('2317','鴻海','stock','twse','1991-06-18'),
		('6488','環球晶','stock','tpex','2015-09-25'), ('2412','中華電','stock','twse','2000-10-27'),
		('2881','富邦金','stock','twse','2001-12-19'), ('5425','台半','stock','tpex','2000-02-21'),
		('0050','元大台灣50','etf','twse','2003-06-30')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload,fetched_at)
		SELECT dataset,symbol,date,record_key,revision,payload,fetched_at FROM jsonb_to_recordset($1)
		AS r(dataset text,symbol text,date date,record_key text,revision bigint,payload jsonb,fetched_at timestamptz)`,
		json.RawMessage(raw))
	check := func(symbol, date string, want any) {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/instruments/"+symbol+"?date="+date, nil)
		if got := body["pine_shares_outstanding_total"]; status != 200 || got != want {
			t.Fatalf("%s on %s: status %d, quantity %v, want %v", symbol, date, status, got, want)
		}
	}
	const day = "2026-11-27"
	const honHai = float64(14074216922)
	for symbol, qty := range map[string]float64{"2330": 25932400000, "2317": honHai, "6488": 528114000.00000006, "2412": 7757450000} {
		check(symbol, day, qty)
		check(symbol, "2026-11-26", nil)
	}
	for _, symbol := range []string{"0050", "2881"} {
		check(symbol, day, nil)
	}
	// The float takes the insiders' latest holdings published by the analysis
	// date out of the total, with the float ratio at six decimal places; a
	// report over four months old is not used, nor is a month backfilled from
	// MOPS's history, whose report date is only estimated.
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload) VALUES
		('MOPSInsiderHoldings','6488','2026-10-31','holdings',1,'{"held":225862683,"published_on":"2026-11-20"}'),
		('MOPSInsiderHoldings','2330','2026-10-31','holdings',1,'{"held":1,"published_on":"2026-11-20","published_estimated":true}'),
		('MOPSInsiderHoldings','6488','2026-11-30','holdings',1,'{"held":1,"published_on":"2026-12-20"}'),
		('MOPSInsiderHoldings','2412','2026-06-30','holdings',1,'{"held":1,"published_on":"2026-07-20"}')`)
	float := func(symbol, date string) any {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/instruments/"+symbol+"?date="+date, nil)
		if status != 200 {
			t.Fatalf("%s on %s: status %d", symbol, date, status)
		}
		return body["pine_shares_outstanding_float"]
	}
	total, ratio := 528114000.00000006, 0.572322
	if got := float("6488", day); got != total*ratio {
		t.Fatalf("6488 float %v, want %v", got, total*ratio)
	}
	for _, symbol := range []string{"2412", "2330", "0050"} {
		if got := float(symbol, day); got != nil {
			t.Fatalf("%s float %v", symbol, got)
		}
	}
	// An issuer without a registered disclosure reads its latest visible
	// balance sheet. TradingView's 247,716,000 for 5425 keeps the 2,999,750
	// shares held by the issuer, which the registered series subtract.
	check("5425", day, float64(244716250))
	f.sql(t, `UPDATE instruments SET isin='TW0002330008' WHERE symbol='6488'`)
	check("6488", day, nil)
	f.sql(t, `UPDATE dataset_records SET payload=payload-'value'
		WHERE symbol='2330' AND payload->>'type'='NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'`)
	check("2330", day, nil)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload)
		SELECT dataset,symbol,date,'conflict',revision+1,jsonb_set(payload,'{value}','3')
		FROM dataset_records WHERE symbol='2412' AND payload->>'type'='OrdinaryShare'`)
	check("2412", day, nil)
	f.sql(t, `INSERT INTO prices(symbol,date,market,source,revision) VALUES('2317','2026-11-30','twse','test',1)`)
	check("2317", "2026-11-30", nil)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload,fetched_at)
		SELECT dataset,symbol,'2026-11-30',record_key,revision+1,jsonb_set(payload,'{date}','"2026-11-30"'),
		'2026-11-30T17:00:00+08' FROM dataset_records WHERE symbol='2317' AND date='2026-11-27'`)
	check("2317", "2026-11-30", honHai)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{NumberOfSharesIssued}','1')
		WHERE symbol='2317' AND date='2026-11-30'`)
	check("2317", "2026-11-30", nil)
	check("2317", day, honHai)
	f.sql(t, `UPDATE dataset_records SET payload=jsonb_set(payload,'{NumberOfSharesIssued}','14028648626')
		WHERE symbol='2317' AND date='2026-11-30'`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload,fetched_at)
		VALUES('TaiwanStockBalanceSheet','2317','2026-12-31','future',2,
		'{"date":"2026-12-31","stock_id":"2317","type":"OrdinaryShare","value":140757465000}','2027-04-02T08:00:00+08')`)
	check("2317", "2027-03-30", honHai)
	f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		VALUES('TaiwanStockBalanceSheet','2317','2026-12-31','future','2027-03-31T01:00:00+08',
		'2027-03-31T08:00:00+08','https://mops.twse.com.tw/','{}',2)`)
	check("2317", "2027-03-30", honHai)
	check("2317", "2027-03-31", nil)
	check("2317", "2027-04-02", nil)
}
