package importer

import (
	"github.com/xuri/excelize/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"twstock/internal/analysis"
)

func workbookPath(t *testing.T) string {
	t.Helper()
	if p := os.Getenv("TEST_WORKBOOK"); p != "" {
		return p
	}
	p := filepath.Join("..", "..", "testdata", "sop.xlsx")
	if _, e := os.Stat(p); e != nil {
		t.Fatal("golden workbook missing")
	}
	return p
}
func TestWorkbookQuarantineAndGoldenDirections(t *testing.T) {
	data, e := os.ReadFile(workbookPath(t))
	if e != nil {
		t.Fatal(e)
	}
	p, e := Parse("sop.xlsx", data)
	if e != nil {
		t.Fatal(e)
	}
	quarantined := 0
	byKey := map[string]Record{}
	for _, r := range p.Records {
		if r.Quarantined {
			quarantined++
			if r.Date != "2026-09-24" {
				t.Fatal("unexpected quarantine date", r.Date)
			}
		}
		byKey[r.Date+"|"+r.Symbol] = r
	}
	if quarantined != 102 {
		t.Fatalf("quarantined=%d", quarantined)
	}
	f, e := excelize.OpenFile(workbookPath(t))
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	rows, e := f.GetRows("個股籌碼統計", excelize.Options{RawCellValue: true})
	if e != nil {
		t.Fatal(e)
	}
	counts := map[string]int{}
	checked := 0
	for _, row := range rows[1:] {
		if len(row) < 2 {
			continue
		}
		date, e := parseDate(row[0])
		if e != nil {
			t.Fatal(e)
		}
		rec, ok := byKey[date+"|"+row[1]]
		if !ok {
			t.Fatalf("missing %s %s", date, row[1])
		}
		val := func(k string) *float64 {
			v, ok := rec.Values[k]
			if !ok {
				return nil
			}
			return &v
		}
		d := analysis.Day{Date: date, Metrics: analysis.Metrics{M1: val("m1"), M5: val("m5"), M10: val("m10"), M20: val("m20"), BrokerDays: val("broker_days"), TrustDays: val("trust_days"), TrustRatio: val("trust_ratio")}}
		rules := analysis.DefaultRules()
		rules.DirectionBasis = "" // Original workbook formula.
		got := analysis.Evaluate([]analysis.Day{d}, 0, rules, "stock")
		expected := "neutral"
		if len(row) > 25 {
			if row[25] == "偏多" {
				expected = "bullish"
			} else if row[25] == "偏空" {
				expected = "bearish"
			}
		}
		if got.Direction != expected {
			t.Errorf("%s %s got %s want %s", date, row[1], got.Direction, expected)
		}
		counts[got.Direction]++
		checked++
	}
	if checked != 102 || counts["bullish"] != 8 || counts["bearish"] != 6 {
		t.Fatal(checked, counts)
	}
	// Compare valid three-session list rows against the saved Excel result, not stale latest-day input.
	grouped := map[string][]analysis.Day{}
	for _, rec := range p.Records {
		if rec.Quarantined {
			continue
		}
		val := func(k string) *float64 {
			v, ok := rec.Values[k]
			if !ok {
				return nil
			}
			return &v
		}
		grouped[rec.Symbol] = append(grouped[rec.Symbol], analysis.Day{Date: rec.Date, Metrics: analysis.Metrics{E: val("e"), F: val("f"), G: val("g")}})
	}
	results := map[string]string{}
	for symbol, days := range grouped {
		sort.Slice(days, func(i, j int) bool { return days[i].Date < days[j].Date })
		for i := range days {
			r := analysis.Evaluate(days, i, analysis.DefaultRules(), "stock")
			if r.ListSignal != "insufficient" {
				results[days[i].Date+"|"+symbol] = r.ListSignal
			}
		}
	}
	rows, e = f.GetRows("名單", excelize.Options{RawCellValue: true})
	if e != nil {
		t.Fatal(e)
	}
	matched := 0
	for _, row := range rows {
		if len(row) < 8 {
			continue
		}
		date, e := parseDate(row[0])
		if e != nil {
			continue
		}
		got, ok := results[date+"|"+row[1]]
		if !ok {
			continue
		}
		expected := "none"
		switch {
		case strings.Contains(row[7], "續抱"):
			expected = "hold"
		case strings.Contains(row[7], "閃電"):
			expected = "launch"
		case strings.Contains(row[7], "斜率"):
			expected = "improve"
		case strings.Contains(row[7], "轉空"):
			expected = "bearish"
		}
		if got != expected {
			t.Errorf("list %s %s got %s want %s", date, row[1], got, expected)
		}
		matched++
	}
	if matched < 1500 {
		t.Fatalf("only checked %d list rows", matched)
	}
}
func TestCSVUnitsZeroAndLeadingZero(t *testing.T) {
	p, e := Parse("data.csv", []byte("date,symbol,name,e_pct,f_pct,g_pct,trust_ratio_pct\n2026-09-23,0050,ETF,1,10,,0\n"))
	if e != nil {
		t.Fatal(e)
	}
	r := p.Records[0]
	if r.Symbol != "0050" || r.Values["e"] != .01 || r.Values["f"] != .1 || r.Values["trust_ratio"] != 0 {
		t.Fatal(r)
	}
	if _, ok := r.Values["g"]; ok {
		t.Fatal("missing turned into zero")
	}
}
func TestCSVRejectsDuplicatesAndInvalidNumbers(t *testing.T) {
	for _, data := range []string{
		"date,symbol,name\n2026-09-23,2330,台積電\n2026-09-23,2330,台積電\n",
		"date,symbol,name,e_pct\n2026-09-23,2330,台積電,no\n",
	} {
		if _, e := Parse("data.csv", []byte(data)); e == nil {
			t.Fatal("expected error")
		}
	}
}
