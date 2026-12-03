package httpapi

import (
	"encoding/json"
	"os"
	"testing"
)

func TestPineReportedShareholders(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/pine-site-taiwan-holder-register-20261128.json")
	if err != nil {
		t.Fatal(err)
	}
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,kind,market,listed_on) VALUES
		('2317','鴻海','stock','twse','1991-06-18'), ('6488','環球晶','stock','tpex','2015-09-25'),
		('5425','台半','stock','tpex','2000-02-21'), ('2330','台積電','stock','twse','1994-09-05'),
		('0050','元大台灣50','etf','twse','2003-06-30')`)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload)
		SELECT 'TaiwanStockShareholding',symbol,date,record_key,revision,payload FROM jsonb_to_recordset($1)
		AS r(symbol text,date date,record_key text,revision bigint,payload jsonb)`, json.RawMessage(raw))
	check := func(symbol, cutoff string, want any) {
		t.Helper()
		status, result := otpHTTP(t, f.client, f.srv.URL, "GET", "/instruments/"+symbol+"?date="+cutoff, nil)
		if status != 200 || result["pine_shareholders"] != want {
			t.Errorf("%s at %s: status %d, shareholders %v, want %v", symbol, cutoff, status, result["pine_shareholders"], want)
		}
	}
	const day = "2026-11-27"
	for symbol, holders := range map[string]float64{"2317": 725412, "6488": 38244, "5425": 64891} {
		check(symbol, day, holders)
		check(symbol, "2026-11-26", nil)
	}
	check("0050", day, nil)
	check("2330", day, nil)
	f.sql(t, `UPDATE instruments SET isin='TW0002330008' WHERE symbol='5425'`)
	check("5425", day, nil)
	f.sql(t, `UPDATE instruments SET isin='TW0005425003' WHERE symbol='5425'`)
	check("5425", day, float64(64891))
	// The reporting date was a Sunday. Both trading days surrounding it
	// independently have to agree with the capital in the issuer's table.
	f.sql(t, `DELETE FROM dataset_records WHERE dataset='TaiwanStockShareholding' AND symbol='5425' AND date='2024-04-22'`)
	check("5425", day, nil)
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,revision,payload)
		SELECT dataset,symbol,date,'conflicting-count',revision+1,jsonb_set(payload,'{NumberOfSharesIssued}','1')
		FROM dataset_records WHERE dataset='TaiwanStockShareholding' AND symbol='2317'`)
	check("2317", day, nil)
	check("6488", day, float64(38244))
}
