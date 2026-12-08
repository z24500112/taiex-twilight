package r4

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
)

// TestWorkbookColumns compares the engine with the user's accepted workbook
// (暮盤_R4_崩盤破底反轉判讀.xlsx, sheet 每日總指標, header on row 7) cell by
// cell for the published columns. R4_WORKBOOK names the file.
func TestWorkbookColumns(t *testing.T) {
	h := loadHandoff(t)
	path := os.Getenv("R4_WORKBOOK")
	if path == "" {
		t.Skip("R4_WORKBOOK is not set")
	}
	book, e := excelize.OpenFile(path)
	if e != nil {
		t.Fatal(e)
	}
	defer book.Close()
	sheet, e := book.GetRows("每日總指標")
	if e != nil {
		t.Fatal(e)
	}
	res, e := Compute(h.Rows)
	if e != nil {
		t.Fatal(e)
	}
	header := map[string]int{}
	for j, name := range sheet[6] {
		header[name] = j
	}
	columns := []string{"日期", "主狀態", "風險分數", "本波首次警報", "大回檔警報存續", "原引擎狀態碼", "原引擎適用域",
		"崩盤警報原值1/0", "R4主判讀", "R4崩盤警報", "R4再破底預測", "R4反轉有效性", "R4目前有效鎖點"}
	for _, c := range columns {
		if _, ok := header[c]; !ok {
			t.Fatalf("workbook has no column %s", c)
		}
	}
	slash := func(s string) string { return strings.ReplaceAll(s, "-", "/") }
	text := func(v any) string {
		switch x := v.(type) {
		case nil:
			return ""
		case *int:
			if x == nil {
				return ""
			}
			return fmt.Sprint(*x)
		case *bool:
			if x == nil {
				return ""
			}
			if *x {
				return "1"
			}
			return "0"
		}
		return fmt.Sprint(v)
	}
	cells, failures, rows := 0, 0, 0
	for _, row := range sheet[7:] {
		if len(row) == 0 || row[0] == "" {
			continue
		}
		cell := func(c string) string {
			if j := header[c]; j < len(row) {
				return strings.TrimSpace(row[j])
			}
			return ""
		}
		date := strings.ReplaceAll(cell("日期"), "/", "-")
		p, e := res.Payload(date, h.Labels)
		if e != nil {
			t.Fatalf("%s: %v", date, e)
		}
		rows++
		k := res.byDate[date]
		lock := "無有效鎖點"
		if l := p.R4.ActiveLockedLow; l != nil {
			lock = formatNumber(l.Value)
		}
		first := ""
		if w := res.days[k].crash.firstWarning; w != "" {
			first = slash(w)
		}
		got := map[string]string{"日期": slash(date), "主狀態": p.LegacyExcel.C, "風險分數": text(p.Risk.Score),
			"本波首次警報": first, "大回檔警報存續": p.LegacyExcel.F, "原引擎狀態碼": text(p.StateCode),
			"原引擎適用域": p.Scope, "崩盤警報原值1/0": text(p.CrashActive), "R4主判讀": p.R4.MainReading,
			"R4崩盤警報": p.R4.Crash.Label, "R4再破底預測": p.R4.Rebreak.Label, "R4反轉有效性": p.R4.Reversal.Label,
			"R4目前有效鎖點": lock}
		for _, c := range columns {
			cells++
			if want := cell(c); want != got[c] {
				failures++
				if failures <= 20 {
					t.Errorf("%s %s: workbook %q, engine %q", date, c, want, got[c])
				}
			}
		}
	}
	if rows != len(res.Dates()) {
		t.Errorf("workbook has %d days, engine %d", rows, len(res.Dates()))
	}
	t.Logf("compared %d days, %d cells, %d differences", rows, cells, failures)
}

// formatNumber prints a value with thousands separators and two decimals.
func formatNumber(v float64) string {
	s := fmt.Sprintf("%.2f", v)
	whole, frac, _ := strings.Cut(s, ".")
	var b strings.Builder
	for i, ch := range whole {
		if i > 0 && (len(whole)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(ch)
	}
	return b.String() + "." + frac
}
