package httpapi

import (
	"context"
	"math"
	"os"
	"testing"

	"twstock/internal/research"
)

// research-v20: revenue and the statements' figures count from the day by
// which they must be filed, or from the day the site had them.
func TestFilingDeadlines(t *testing.T) {
	if os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("set TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	ctx := context.Background()
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,industry) VALUES('9971','期限甲','twse','stock','半導體業'),('9972','期限金','twse','stock','金融保險') ON CONFLICT DO NOTHING;
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,true,'test' FROM generate_series('2025-01-01'::date,'2025-12-31','1 day') d ON CONFLICT DO NOTHING;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision) SELECT s,d,100,101,99,100,1000,100000,'twse','test',1 FROM generate_series('2025-01-01'::date,'2025-12-31','1 day') d,unnest(ARRAY['9971','9972']) s;
		-- The site had last year's figures long after they were filed.
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at)
		SELECT 'TaiwanStockFinancialStatements',s,q,t,jsonb_build_object('type',t,'value',v*extract(month FROM q)/3),1,'2026-10-01T00:00:00+08:00' FROM unnest(ARRAY['9971','9972']) s,
			unnest(ARRAY['2025-03-31','2025-06-30','2025-09-30']::date[]) q,(VALUES('EPS',1),('Revenue',100),('GrossProfit',40),('IncomeAfterTaxes',10)) x(t,v);
		UPDATE dataset_records SET record_key='IncomeAfterTax',payload=payload||'{"type":"IncomeAfterTax"}' WHERE symbol='9972' AND record_key='IncomeAfterTaxes';
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision,fetched_at)
		SELECT 'TaiwanStockBalanceSheet','9971',q,t,jsonb_build_object('type',t,'value',v),1,'2026-10-01T00:00:00+08:00' FROM unnest(ARRAY['2024-12-31','2025-03-31']::date[]) q,(VALUES('Equity',100),('TotalAssets',400),('Liabilities',300)) x(t,v);
		INSERT INTO dataset_records(dataset,symbol,date,record_key,payload,revision)
		SELECT 'TaiwanStockMonthRevenue','9971',(m+interval '1 month')::date,'0',jsonb_build_object('revenue',CASE WHEN m='2025-07-01' THEN 150 ELSE 100 END,'revenue_year',extract(year FROM m)::int,'revenue_month',extract(month FROM m)::int)
			||CASE WHEN m='2025-08-01' THEN jsonb_build_object('create_time','2025-09-03') ELSE '{}' END,1 FROM generate_series('2024-06-01'::timestamp,'2025-08-01','1 month') m;`)
	fields := []string{"eps", "gross_margin", "net_margin", "debt_ratio", "roe", "revenue", "revenue_mom", "revenue_yoy"}
	d := research.DefaultDefinition()
	d.Entry = research.Condition{Op: "and"}
	for _, field := range fields {
		d.Entry.Children = append(d.Entry.Children, research.Condition{Op: "gt", Left: research.Operand{Field: field}, Right: research.Operand{Value: 0.}})
	}
	days := func(symbol, version string) map[string]map[string]any {
		t.Helper()
		in, err := research.LoadVersion(ctx, f.app.S, d, research.Instrument{Symbol: symbol, Market: "twse", Kind: "stock"}, "2025-05-01", "2025-12-31", version)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]map[string]any{}
		for _, b := range in.Daily {
			out[b.Date] = b.Values
		}
		return out
	}
	check := func(days map[string]map[string]any, date, field string, want any) {
		t.Helper()
		got := days[date][field]
		a, ok1 := got.(float64)
		b, ok2 := want.(float64)
		if (want == nil) != (got == nil) || want != nil && (!ok1 || !ok2 || math.Abs(a-b) > 1e-9) {
			t.Errorf("%s %s: %v, want %v", date, field, got, want)
		}
	}
	company, bank := days("9971", research.EngineVersion), days("9972", research.EngineVersion)
	for _, c := range []struct {
		date, field string
		want        any
	}{
		// The first quarter's report by May 15, with its margins and returns.
		{"2025-05-14", "eps", nil}, {"2025-05-15", "eps", 1.}, {"2025-05-15", "gross_margin", 0.4}, {"2025-05-14", "debt_ratio", 0.75}, {"2025-05-15", "roe", 0.1},
		{"2025-08-13", "eps", 1.}, {"2025-08-14", "eps", 2.}, {"2025-11-13", "eps", 2.}, {"2025-11-14", "eps", 3.},
		// July's revenue on August 10; August's as soon as the site had it.
		{"2025-08-09", "revenue", 100.}, {"2025-08-10", "revenue", 150.}, {"2025-08-10", "revenue_yoy", 0.5}, {"2025-08-10", "revenue_mom", 0.5},
		{"2025-09-02", "revenue", 150.}, {"2025-09-03", "revenue", 100.}, {"2025-09-03", "revenue_mom", 100./150 - 1},
	} {
		check(company, c.date, c.field, c.want)
	}
	// A financial company has longer.
	for _, c := range []struct {
		date string
		want any
	}{{"2025-05-15", nil}, {"2025-05-29", nil}, {"2025-05-30", 1.}, {"2025-08-30", 1.}, {"2025-08-31", 2.}, {"2025-11-28", 2.}, {"2025-11-29", 3.}} {
		check(bank, c.date, "eps", c.want)
	}
	check(bank, "2025-05-30", "net_margin", 0.1)
	// A backtest of an earlier version keeps to evidence, and has none.
	for date, values := range days("9971", research.IntradayConditionsEngineVersion) {
		if values["eps"] != nil || values["revenue"] != nil {
			t.Fatal("an earlier version changed", date)
		}
	}
	// Evidence of the announcement is when the figure counts from.
	f.sql(t, `INSERT INTO research_publications(dataset,symbol,period,record_key,published_at,available_at,source_url,evidence,revision)
		VALUES('TaiwanStockFinancialStatements','9971','2025-06-30','EPS','2025-08-05T18:00:00+08:00','2025-08-06T09:00:00+08:00','https://mops.twse.com.tw/','{}',1)`)
	company = days("9971", research.EngineVersion)
	check(company, "2025-08-05", "eps", 1.)
	check(company, "2025-08-06", "eps", 2.)
	// The input says what it rests on: each report once, up to the last day.
	in, err := research.Load(ctx, f.app.S, d, research.Instrument{Symbol: "9971", Market: "twse", Kind: "stock"}, "2025-08-01", "2025-08-14")
	if err != nil {
		t.Fatal(err)
	}
	basis := map[string]string{}
	for _, source := range in.Sources {
		if at, ok := source["available_at"].(string); ok {
			key := source["dataset"].(string) + " " + source["date"].(string)
			if basis[key] != "" {
				t.Fatal("twice", key)
			}
			basis[key] = at[:10] + " " + source["basis"].(string)
		}
	}
	if len(basis) != 18 || basis["TaiwanStockFinancialStatements 2025-03-31"] != "2025-05-15 filing_deadline" || basis["TaiwanStockFinancialStatements 2025-06-30"] != "2025-08-06 announcement" || basis["TaiwanStockMonthRevenue 2025-08-01"] != "2025-08-10 filing_deadline" {
		t.Fatal(len(basis), basis)
	}
	// A screening of a day reads the same as the days of a range.
	screen := research.DefaultScreen()
	screen.Condition = d.Entry
	in, err = research.LoadScreen(ctx, f.app.S, screen.Research(), research.Instrument{Symbol: "9971", Market: "twse", Kind: "stock"}, "2025-08-10")
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range fields {
		check(map[string]map[string]any{"day": in.Daily[len(in.Daily)-1].Values}, "day", field, company["2025-08-10"][field])
	}
}
