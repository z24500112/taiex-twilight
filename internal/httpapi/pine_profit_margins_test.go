package httpapi

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestPineTaiwanProfitMargins(t *testing.T) {
	f := recoverySetup(t)
	cutoff := seedPineStatementSnapshot(t, f, "", "pine-site-taiwan-profit-margins-20261128-inputs.json.gz")
	var observations []pineBalanceQuery
	read := func(ticker, field, period, end string) {
		t.Helper()
		status, body := otpHTTP(t, f.client, f.srv.URL, "GET", "/pine-data/"+ticker+
			"?function=financial&field="+field+"&period="+period+"&end="+end, nil)
		observations = append(observations, pineBalanceQuery{ticker, field, period, end, status, body})
	}
	fields := []string{"TOTAL_REVENUE", "GROSS_PROFIT", "OPER_INCOME", "NET_INCOME", "GROSS_MARGIN", "OPERATING_MARGIN", "NET_MARGIN"}
	for _, ticker := range []string{"TWSE:2330", "TWSE:2317", "TPEX:6488", "TWSE:0050"} {
		for _, period := range []string{"FQ", "FH", "FY", "TTM"} {
			for _, field := range fields {
				read(ticker, field, period, cutoff)
			}
		}
	}
	for _, end := range []string{"2026-11-12", "2026-11-13"} {
		for _, field := range fields {
			read("TWSE_DLY:2330", field, "FQ", end)
		}
	}
	if path := os.Getenv("PINE_PROFIT_MARGIN_CAPTURE"); path != "" {
		writeBalanceQueries(t, path, observations)
		return
	}
	assertBalanceQuerySnapshot(t, "pine-site-taiwan-profit-margins-20261128-after.json.gz", observations)
	for _, q := range observations {
		if q.Field == "OPERATING_MARGIN" && q.Period == "TTM" {
			if q.Status != 404 || q.Body["error"] != "Symbol resolve error: FUND:"+strings.Replace(q.Ticker, ":", ";", 1)+";OPERATING_MARGIN_TTM" {
				t.Fatalf("unexpected strict response: %+v", q)
			}
		} else if q.Status != 200 || (pineMarginNumerators[q.Field] != "" && q.Body["unit"] != "percent") {
			t.Fatalf("unexpected financial response: %+v", q)
		}
	}
	for field, published := range map[string]float64{"GROSS_MARGIN": 65.4074667402019, "OPERATING_MARGIN": 58.6195710149165, "NET_MARGIN": 51.0669467395779} {
		var prior, available, current []any
		for _, q := range observations {
			if q.Field != field || q.Period != "FQ" {
				continue
			}
			switch {
			case q.Ticker == "TWSE_DLY:2330" && q.End == "2026-11-12":
				prior = q.Body["items"].([]any)
			case q.Ticker == "TWSE_DLY:2330" && q.End == "2026-11-13":
				available = q.Body["items"].([]any)
			case q.Ticker == "TWSE:2330" && q.End == cutoff:
				current = q.Body["items"].([]any)
			}
		}
		if len(available) != len(prior)+1 || !reflect.DeepEqual(prior, available[:len(prior)]) ||
			!reflect.DeepEqual(current, available) || available[len(prior)].(map[string]any)["value"] != published {
			t.Fatalf("%s cutoff or delayed exchange alias differs: %v / %v", field, prior, available)
		}
	}
}

func TestPineTaiwanProfitMarginsAccountingPeriods(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('9123','測試','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		  SELECT '9123',d,10,100,'twse','fixture',1 FROM unnest(ARRAY[date '2024-03-29',date '2024-06-28',
		    date '2024-09-30',date '2024-12-31',date '2025-06-30']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		  SELECT 'TaiwanStockFinancialStatements','9123',d,k,jsonb_build_object('stock_id','9123','date',d,'type',k,'value',v),1
		  FROM (VALUES (date '2024-03-31',100,10),(date '2024-06-30',300,60),(date '2024-09-30',0,8),
		               (date '2024-12-31',600,-18),(date '2025-06-30',500,45)) r(d,revenue,profit)
		  CROSS JOIN LATERAL (VALUES ('Revenue',revenue),('EquityAttributableToOwnersOfParent',profit)) s(k,v);
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		  SELECT dataset,symbol,date,record_key,date+15,date+15,'https://example.com/filed',
		    '{"period_months":3,"fiscal_year_end_month":12}',revision FROM dataset_records WHERE symbol='9123'`)
	read := func(period string) []any {
		t.Helper()
		q := f.pineBalanceQuery(t, "TWSE:9123", "NET_MARGIN", period, "2025-09-30")
		if q.Status != 200 || q.Body["unit"] != "percent" {
			t.Fatalf("%s: %+v", period, q)
		}
		return q.Body["items"].([]any)
	}
	fq := read("FQ")
	if len(fq) != 5 || fq[2].(map[string]any)["value"] != nil || fq[3].(map[string]any)["value"] != float64(-3) {
		t.Fatalf("zero revenue should clear the carried margin; negative profit should retain its sign: %v", fq)
	}
	for _, period := range []string{"TTM", "FY"} {
		points := read(period)
		if len(points) != 1 || points[0].(map[string]any)["value"] != float64(6) {
			t.Fatalf("%s should divide the two totals for four consecutive quarters: %v", period, points)
		}
	}
	if half := read("FH"); len(half) != 0 {
		t.Fatalf("quarterly observations supplied an undisclosed half-year: %v", half)
	}
	f.sql(t, `INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		  SELECT dataset,symbol,date,'conflicting-profit',jsonb_set(payload,'{value}','11'),1 FROM dataset_records
		  WHERE symbol='9123' AND date='2024-03-31' AND record_key='EquityAttributableToOwnersOfParent';
		INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		  SELECT dataset,symbol,period,'conflicting-profit',published_at,available_at,source_url,evidence,revision
		  FROM research_publications WHERE symbol='9123' AND period='2024-03-31' AND record_key='EquityAttributableToOwnersOfParent'`)
	if q := f.pineBalanceQuery(t, "TWSE:9123", "NET_MARGIN", "TTM", "2025-09-30"); q.Status != 422 {
		t.Fatalf("conflicting published operands: %+v", q)
	}
}
