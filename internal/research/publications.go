package research

import (
	"context"
	"fmt"
	"sort"
	"time"
	"twstock/internal/store"
)

// Only rows attached to independently verified publication evidence are eligible.
// Dataset dates, create_time and fetched_at never stand in for announcement time.
func applyPublications(ctx context.Context, s *store.Store, in *Input) error {
	rows, e := s.JSON(ctx, `SELECT jsonb_build_object('dataset',r.dataset,'date',r.date,'record_key',r.record_key,'revision',r.revision,'payload',r.payload,'available_at',p.available_at,'published_at',p.published_at,'source_url',p.source_url,'evidence',p.evidence) FROM dataset_records r JOIN research_publications p ON p.dataset=r.dataset AND p.symbol=r.symbol AND p.period=r.date AND p.record_key=r.record_key AND p.revision=r.revision WHERE r.symbol=$1 AND p.available_at>=p.published_at AND p.source_url<>'' ORDER BY p.available_at,r.date,r.record_key`, in.Instrument.Symbol)
	if e != nil {
		return e
	}
	in.Sources = append(in.Sources, rows...)
	periods := map[string]map[string]map[string]float64{}
	cursor := 0
	for i := range in.Daily {
		b := &in.Daily[i]
		day, _ := time.ParseInLocation("2006-01-02", b.Date, time.FixedZone("Taipei", 8*3600))
		cutoff := day.AddDate(0, 0, 1)
		for cursor < len(rows) {
			r := rows[cursor]
			at, err := time.Parse(time.RFC3339, text(r["available_at"]))
			if err != nil {
				cursor++
				continue
			}
			if !at.Before(cutoff) {
				break
			}
			cursor++
			dataset := text(r["dataset"])
			p, _ := r["payload"].(map[string]any)
			period := text(r["date"])
			if dataset == "TaiwanStockMonthRevenue" {
				period = fmt.Sprintf("%04d-%02d-01", int(number(p["revenue_year"])), int(number(p["revenue_month"])))
			}
			if !validDate(period) {
				continue
			}
			if periods[dataset] == nil {
				periods[dataset] = map[string]map[string]float64{}
			}
			if periods[dataset][period] == nil {
				periods[dataset][period] = map[string]float64{}
			}
			if dataset == "TaiwanStockMonthRevenue" {
				if v, ok := num(p["revenue"]); ok {
					periods[dataset][period]["revenue"] = v
				}
			} else if v, ok := num(p["value"]); ok {
				periods[dataset][period][text(p["type"])] = v
			}
		}
		if in.Instrument.Kind == "etf" {
			continue
		}
		latest := func(dataset string) (string, map[string]float64) {
			keys := []string{}
			for k := range periods[dataset] {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			if len(keys) == 0 {
				return "", nil
			}
			k := keys[len(keys)-1]
			return k, periods[dataset][k]
		}
		month, m := latest("TaiwanStockMonthRevenue")
		if m != nil {
			b.Values["revenue"] = m["revenue"]
			t, _ := time.Parse("2006-01-02", month)
			for field, n := range map[string]int{"revenue_mom": 1, "revenue_yoy": 12} {
				previous := periods["TaiwanStockMonthRevenue"][t.AddDate(0, -n, 0).Format("2006-01-02")]
				if v, ok := previous["revenue"]; ok && v > 0 {
					b.Values[field] = m["revenue"]/v - 1
				}
			}
		}
		quarter, f := latest("TaiwanStockFinancialStatements")
		if f != nil {
			if v, ok := f["EPS"]; ok {
				b.Values["eps"] = v
			}
			if revenue, ok := f["Revenue"]; ok && revenue > 0 {
				for field, key := range map[string]string{"gross_margin": "GrossProfit", "operating_margin": "OperatingIncome", "net_margin": "IncomeAfterTaxes"} {
					if v, ok := f[key]; ok {
						b.Values[field] = v / revenue
					}
				}
			}
		}
		_, bs := latest("TaiwanStockBalanceSheet")
		if bs != nil {
			if a, ok := bs["TotalAssets"]; ok && a > 0 {
				if l, ok := bs["Liabilities"]; ok {
					b.Values["debt_ratio"] = l / a
				}
			}
		}
		// ROE/ROA are single-quarter profit divided by the average opening/closing
		// balance sheet amount, without annualizing or combining mismatched periods.
		t, err := time.Parse("2006-01-02", quarter)
		if err == nil {
			prior := time.Date(t.Year(), t.Month()-2, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format("2006-01-02")
			current := periods["TaiwanStockBalanceSheet"][quarter]
			old := periods["TaiwanStockBalanceSheet"][prior]
			if profit, ok := f["IncomeAfterTaxes"]; ok {
				for field, key := range map[string]string{"roe": "Equity", "roa": "TotalAssets"} {
					a, ok := current[key]
					v, ok2 := old[key]
					if ok && ok2 && a+v > 0 {
						b.Values[field] = profit / ((a + v) / 2)
					}
				}
			}
		}
		_, cash := latest("TaiwanStockCashFlowsStatement")
		if v, ok := cash["CashFlowsFromOperatingActivities"]; ok {
			b.Values["operating_cashflow"] = v
		}
	}
	return nil
}
