package httpapi

import (
	"reflect"
	"testing"
)

// Research and development expenses come from the MOPS income statements: a
// quarter is the quarter's column, the fourth quarter the year less the first
// three, and each period plots on the date of the site's revenue for it.
func TestPineResearchAndDevelopmentFromMOPS(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('9124','研發','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		  SELECT '9124',d,10,100,'twse','fixture',1 FROM unnest(ARRAY[date '2024-03-29',date '2024-06-28',
		    date '2024-09-30',date '2024-12-31',date '2025-03-31']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		  SELECT 'TaiwanStockFinancialStatements','9124',d,'Revenue',jsonb_build_object('stock_id','9124','date',d,'type','Revenue','value',v),1
		  FROM (VALUES (date '2024-03-31',100000000),(date '2024-06-30',200000000),(date '2024-09-30',300000000),
		    (date '2024-12-31',400000000)) r(d,v);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		  SELECT 'MOPSIncomeStatement','9124',d,'6300/'||m,jsonb_build_object('type','6300','months',m,'value',v,'unit','TWD'),1
		  FROM (VALUES (date '2024-03-31',3,10000000),(date '2024-06-30',3,20000000),(date '2024-06-30',6,30000000),
		    (date '2024-09-30',3,30000000),(date '2024-09-30',9,60000000),(date '2024-12-31',12,100000000)) r(d,m,v)`)
	values := func(field, period string) []any {
		t.Helper()
		q := f.pineBalanceQuery(t, "TWSE:9124", field, period, "2025-06-30")
		if q.Status != 200 {
			t.Fatalf("%s %s: %+v", field, period, q)
		}
		var out []any
		for _, point := range q.Body["items"].([]any) {
			out = append(out, point.(map[string]any)["value"])
		}
		return out
	}
	for _, check := range []struct {
		field, period string
		want          []any
	}{
		{"RESEARCH_AND_DEV", "FQ", []any{-1e7, -2e7, -3e7, -4e7}},
		{"RESEARCH_AND_DEV", "FY", []any{-1e8}},
		{"RESEARCH_AND_DEV", "TTM", []any{-1e8}},
		{"RESEARCH_AND_DEVELOP_TO_REVENUE", "FQ", []any{10.0, 10.0, 10.0, 10.0}},
	} {
		if got := values(check.field, check.period); !reflect.DeepEqual(got, check.want) {
			t.Fatalf("%s %s = %v, want %v", check.field, check.period, got, check.want)
		}
	}
	// A fourth quarter without the nine months to date has no quarter.
	f.sql(t, `DELETE FROM dataset_records WHERE dataset='MOPSIncomeStatement' AND date='2024-09-30' AND record_key='6300/9'`)
	if got := values("RESEARCH_AND_DEV", "FQ"); !reflect.DeepEqual(got, []any{-1e7, -2e7, -3e7}) {
		t.Fatalf("FQ without nine months = %v", got)
	}
}

// Selling, general and administrative expenses give up the depreciation and
// amortization charged to operating expenses in the report note by function,
// which the cost of goods takes. A quarter without any note keeps the
// statement lines; one whose note has no depreciation by function has none.
func TestPineOperatingDepreciationMovesToCost(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind) VALUES ('9125','功能別','twse','stock');
		INSERT INTO prices(symbol,date,close,volume,market,source,revision)
		  SELECT '9125',d,10,100,'twse','fixture',1 FROM unnest(ARRAY[date '2024-03-29',date '2024-06-28',date '2024-09-30']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		  SELECT 'TaiwanStockFinancialStatements','9125',d,k,jsonb_build_object('stock_id','9125','date',d,'type',k,'value',v),1
		  FROM (VALUES (date '2024-03-31'),(date '2024-06-30'),(date '2024-09-30')) q(d)
		  CROSS JOIN (VALUES ('Revenue',1000000000),('CostOfGoodsSold',600000000),('GrossProfit',400000000)) l(k,v);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		  SELECT 'MOPSIncomeStatement','9125',d,'6000/3',jsonb_build_object('type','6000','months',3,'value',200000000,'unit','TWD'),1
		  FROM unnest(ARRAY[date '2024-03-31',date '2024-06-30',date '2024-09-30']) d;
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision) VALUES
		  ('MOPSFunctionExpense','9125','2024-03-31','depreciation/3','{"type":"depreciation","months":3,"cost":50000000,"expense":30000000,"value":80000000}',1),
		  ('MOPSFunctionExpense','9125','2024-03-31','amortization/3','{"type":"amortization","months":3,"cost":0,"expense":5000000,"value":5000000}',1),
		  ('MOPSFunctionExpense','9125','2024-09-30','employee_benefits/3','{"type":"employee_benefits","months":3,"cost":1,"expense":1,"value":2}',1)`)
	values := func(field string) []any {
		t.Helper()
		q := f.pineBalanceQuery(t, "TWSE:9125", field, "FQ", "2025-06-30")
		if q.Status != 200 {
			t.Fatalf("%s: %+v", field, q)
		}
		var out []any
		for _, point := range q.Body["items"].([]any) {
			out = append(out, point.(map[string]any)["value"])
		}
		return out
	}
	for field, want := range map[string][]any{
		// Q1 moves 35 million; Q2 has no note; Q3's note has no depreciation,
		// which clears the value.
		"SELL_GEN_ADMIN_EXP_TOTAL": {-1.65e8, -2e8, nil},
		"OPERATING_EXPENSES":       {-1.65e8, -2e8, nil},
		"COST_OF_GOODS":            {-6.35e8, -6e8, nil},
		"GROSS_PROFIT":             {3.65e8, 4e8, nil},
	} {
		if got := values(field); !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %v, want %v", field, got, want)
		}
	}
}
