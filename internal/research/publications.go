package research

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"sort"
	"time"

	"twstock/internal/valuation"
)

// The rows come from publicationsSQL: only those attached to independently
// verified publication evidence.
func applyPublications(ctx context.Context, src loadSource, in *Input) error {
	rows, e := src.publications(ctx, in.Instrument.Symbol)
	if e != nil {
		return e
	}
	in.Sources = append(in.Sources, rows...)
	return announced(in, rows)
}

// applyFilings gives the days the figures their company had to have filed by
// then: monthly revenue by the 10th of the month after, reports by their
// deadlines, a financial company's by its later ones. A figure the site had
// earlier counts from that day, as on the stock page's 估值; one with evidence
// of its announcement from that. The figures are the latest filed: a
// restated one stands for the one it replaced.
func applyFilings(ctx context.Context, src loadSource, in *Input) error {
	rows, err := src.filings(ctx, in.Instrument.Symbol)
	if err != nil {
		return err
	}
	for _, r := range rows {
		// Financial companies' reports name the profit after tax their own way.
		if p, _ := r["payload"].(map[string]any); text(p["type"]) == "IncomeAfterTax" {
			p["type"] = "IncomeAfterTaxes"
		}
		if at := text(r["evidence"]); at != "" {
			r["available_at"], r["basis"] = at, "announcement"
			continue
		}
		day, basis := "", "filing_deadline"
		if p, _ := r["payload"].(map[string]any); text(r["dataset"]) == "TaiwanStockMonthRevenue" {
			day = valuation.RevenueDeadline(int(number(p["revenue_year"]))*12 + int(number(p["revenue_month"])) - 1)
		} else {
			day = valuation.FilingDeadline(text(r["date"]), r["finance"] == true)
		}
		if known := text(r["known"]); len(known) >= 10 && known[:10] < day {
			day, basis = known[:10], "received"
		}
		if !validDate(day) {
			continue
		}
		r["available_at"], r["basis"] = day+"T00:00:00+08:00", basis
	}
	slices.SortStableFunc(rows, func(a, b map[string]any) int { return cmp.Compare(text(a["available_at"]), text(b["available_at"])) })
	// What the days up to the last one rest on: each period of each report
	// once, with when and why it counts from then.
	if n := len(in.Daily); n > 0 {
		seen := map[string]bool{}
		for _, r := range rows {
			at := text(r["available_at"])
			key := text(r["dataset"]) + " " + text(r["date"])
			if at == "" || at[:10] > in.Daily[n-1].Date || seen[key] {
				continue
			}
			seen[key] = true
			in.Sources = append(in.Sources, map[string]any{"dataset": r["dataset"], "date": r["date"], "record_key": r["date"], "available_at": at, "basis": r["basis"]})
		}
	}
	return announced(in, rows)
}

// announced fills the days' fields from rows in the order they came out.
func announced(in *Input, rows []map[string]any) error {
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
