package research

import (
	"cmp"
	"context"
	"fmt"
	"maps"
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
// then (newFilings), and with growth says which have no growth of revenue
// because there is nothing to work it out from (noGrowth).
func applyFilings(ctx context.Context, src loadSource, in *Input, want *wanted, growth bool) error {
	filed, err := src.filings(ctx, in.Instrument.Symbol)
	if err != nil {
		return err
	}
	// What the days up to the last one rest on.
	if n := len(in.Daily); n > 0 {
		until := sort.Search(len(filed.evidence), func(i int) bool { return filed.evidence[i].on > in.Daily[n-1].Date })
		for _, e := range filed.evidence[:until] {
			in.Sources = append(in.Sources, e.source)
		}
	}
	filed.days.apply(in, want)
	if growth {
		return noGrowth(ctx, src, in, filed.days)
	}
	return nil
}

// growthAbsent is why a day has no growth of revenue though nothing is
// missing. A condition reading it does not hold (Explanation.NoBase).
const growthAbsent = "比較月份的營收是 0、負數或官方沒有公布，算不出成長率"

// growthFields are the growths of revenue, by how many months back they compare.
var growthFields = map[string]int{"revenue_mom": 1, "revenue_yoy": 12}

// noGrowth marks the days whose growth of revenue cannot be worked out: the
// revenue compared with is 0 or less, or neither the site nor MOPS's tables
// have one, of a company new to the market. The tables of the month itself
// (which give the ones compared with beside it) or of the month compared with
// must have been read (revenue_months); until then the revenue is missing.
func noGrowth(ctx context.Context, src loadSource, in *Input, filed *announcements) error {
	if len(filed.unbased) == 0 {
		return nil
	}
	read, err := src.revenueMonths(ctx)
	if err != nil {
		return err
	}
	for i := range in.Daily {
		b := &in.Daily[i]
		for field, base := range filed.unbased[b.Date] {
			if !base.stated && !read[base.month] && !read[base.of] {
				continue
			}
			if b.FieldInfo == nil {
				b.FieldInfo = map[string]ChipFieldInfo{}
			}
			b.FieldInfo[field] = ChipFieldInfo{Date: b.Date, Status: "no_base", Reason: growthAbsent, MissingDates: []string{}, Sources: []string{"月營收"}}
		}
	}
	return nil
}

// filings are a stock's monthly revenue and reports in the order they came
// out. They say the same of a day in every run, so the days of a screening
// share them.
type filings struct {
	days *announcements
	// evidence is each period of each report once, with when and why it
	// counts from then.
	evidence []filingEvidence
}
type filingEvidence struct {
	on     string
	source map[string]any
}

// newFilings dates the rows of filingsSQL: monthly revenue by the 10th of the
// month after, reports by their deadlines, a financial company's by its later
// ones. A figure the site had earlier counts from that day, as on the stock
// page's 估值; one with evidence of its announcement from that. The figures
// are the latest filed: a restated one stands for the one it replaced.
func newFilings(rows []map[string]any) *filings {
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
	out := &filings{days: newAnnouncements(rows)}
	seen := map[string]bool{}
	for _, r := range rows {
		at := text(r["available_at"])
		key := text(r["dataset"]) + " " + text(r["date"])
		if at == "" || seen[key] {
			continue
		}
		seen[key] = true
		out.evidence = append(out.evidence, filingEvidence{at[:10], map[string]any{"dataset": r["dataset"], "date": r["date"], "record_key": r["date"], "available_at": at, "basis": r["basis"]}})
	}
	return out
}

// growthInfo keeps of a day's field details those of a growth of revenue that
// cannot be worked out: a held stock's conditions are judged by them.
func growthInfo(info map[string]ChipFieldInfo) map[string]ChipFieldInfo {
	var out map[string]ChipFieldInfo
	for field := range growthFields {
		if absent, ok := info[field]; ok {
			if out == nil {
				out = map[string]ChipFieldInfo{}
			}
			out[field] = absent
		}
	}
	return out
}

// announced fills the days' fields from rows in the order they came out.
func announced(in *Input, rows []map[string]any) error {
	newAnnouncements(rows).apply(in, nil)
	return nil
}

// announcements answer what a stock's reports said by the end of a day. A
// day's answer rests on the reports alone, so it is worked out once, whatever
// days are asked with it; days asked in order go on from the one before.
type announcements struct {
	rows []map[string]any
	// at is when each row came out; zero where that cannot be read.
	at      []time.Time
	periods map[string]map[string]map[string]float64
	cursor  int
	last    string
	values  map[string]map[string]any
	// unbased are the days' growths of revenue without a revenue to compare
	// with, by date and field.
	unbased map[string]map[string]growthBase
}

// growthBase is the month a revenue of the month of is compared with; stated:
// its revenue is known, and 0 or less.
type growthBase struct {
	month, of string
	stated    bool
}

func newAnnouncements(rows []map[string]any) *announcements {
	a := &announcements{rows: rows, at: make([]time.Time, len(rows)), periods: map[string]map[string]map[string]float64{}, values: map[string]map[string]any{}, unbased: map[string]map[string]growthBase{}}
	for i, r := range rows {
		if at, err := time.Parse(time.RFC3339, text(r["available_at"])); err == nil {
			a.at[i] = at
		}
	}
	return a
}

// announcedFields are what announcements answer.
var announcedFields = []string{"revenue", "revenue_mom", "revenue_yoy", "eps", "gross_margin", "operating_margin", "net_margin", "debt_ratio", "roe", "roa", "operating_cashflow"}

func (a *announcements) apply(in *Input, want *wanted) {
	if in.Instrument.Kind == "etf" {
		return
	}
	first := 0
	if !want.before(announcedFields...) {
		first = max(0, want.day())
	}
	for i := first; i < len(in.Daily); i++ {
		maps.Copy(in.Daily[i].Values, a.on(in.Daily[i].Date))
	}
}

// on are the fields of a day; one without a figure is not there.
func (a *announcements) on(date string) map[string]any {
	if values, ok := a.values[date]; ok {
		return values
	}
	if date < a.last {
		return newAnnouncements(a.rows).on(date)
	}
	a.last = date
	day, _ := time.ParseInLocation("2006-01-02", date, time.FixedZone("Taipei", 8*3600))
	cutoff, periods := day.AddDate(0, 0, 1), a.periods
	for a.cursor < len(a.rows) {
		r, at := a.rows[a.cursor], a.at[a.cursor]
		if at.IsZero() {
			a.cursor++
			continue
		}
		if !at.Before(cutoff) {
			break
		}
		a.cursor++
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
	values := map[string]any{}
	a.values[date] = values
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
		values["revenue"] = m["revenue"]
		t, _ := time.Parse("2006-01-02", month)
		for field, n := range growthFields {
			compared := t.AddDate(0, -n, 0).Format("2006-01-02")
			v, ok := periods["TaiwanStockMonthRevenue"][compared]["revenue"]
			if ok && v > 0 {
				values[field] = m["revenue"]/v - 1
				continue
			}
			if a.unbased[date] == nil {
				a.unbased[date] = map[string]growthBase{}
			}
			a.unbased[date][field] = growthBase{compared, month, ok}
		}
	}
	quarter, f := latest("TaiwanStockFinancialStatements")
	if f != nil {
		if v, ok := f["EPS"]; ok {
			values["eps"] = v
		}
		if revenue, ok := f["Revenue"]; ok && revenue > 0 {
			for field, key := range map[string]string{"gross_margin": "GrossProfit", "operating_margin": "OperatingIncome", "net_margin": "IncomeAfterTaxes"} {
				if v, ok := f[key]; ok {
					values[field] = v / revenue
				}
			}
		}
	}
	_, bs := latest("TaiwanStockBalanceSheet")
	if bs != nil {
		if a, ok := bs["TotalAssets"]; ok && a > 0 {
			if l, ok := bs["Liabilities"]; ok {
				values["debt_ratio"] = l / a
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
					values[field] = profit / ((a + v) / 2)
				}
			}
		}
	}
	_, cash := latest("TaiwanStockCashFlowsStatement")
	if v, ok := cash["CashFlowsFromOperatingActivities"]; ok {
		values["operating_cashflow"] = v
	}
	return values
}
