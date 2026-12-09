package r4

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/r4/r4test"
)

func TestFillWorkbookOnStandInTemplate(t *testing.T) {
	template, e := r4test.Template()
	if e != nil {
		t.Fatal(e)
	}
	res, e := Compute(synthetic(900, 42))
	if e != nil {
		t.Fatal(e)
	}
	rep, e := res.Report(nil)
	if e != nil {
		t.Fatal(e)
	}
	last := rep.Days[len(rep.Days)-1]
	out, e := FillWorkbook(template, rep, WorkbookInfo{Through: FrozenThrough, Generated: time.Now(),
		Sources: map[string]map[string]string{last.Date: {"taiex": "本站加權指數正式日線"}}})
	if e != nil {
		t.Fatal(e)
	}
	f, e := excelize.OpenReader(bytes.NewReader(out), excelize.Options{RawCellValue: true})
	if e != nil {
		t.Fatal(e)
	}
	get := func(sheet, cell string) string { v, _ := f.GetCellValue(sheet, cell); return v }
	formula := func(sheet, cell string) string { v, _ := f.GetCellFormula(sheet, cell); return v }
	n := 7 + len(rep.Days)

	// Every day is a generated row, the last with its sources and formulas.
	if serialDate(get("每日總指標", fmt.Sprintf("A%d", n))) != last.Date || get("每日總指標", fmt.Sprintf("AO%d", n)) != "本站加權指數正式日線" {
		t.Fatalf("last row %q %q", get("每日總指標", fmt.Sprintf("A%d", n)), get("每日總指標", fmt.Sprintf("AO%d", n)))
	}
	if got := formula("每日總指標", fmt.Sprintf("AT%d", n)); got != fmt.Sprintf(`IF(AND(ISNUMBER(P%d),ISNUMBER(P%d)),P%d-P%d,"資料不足")`, n, n-1, n, n-1) {
		t.Errorf("AT formula %s", got)
	}
	if get("每日總指標", fmt.Sprintf("BJ%d", n)) != last.R4.MainReading || get("每日總指標", fmt.Sprintf("H%d", n)) != last.Notes {
		t.Errorf("reading %q", get("每日總指標", fmt.Sprintf("BJ%d", n)))
	}
	if get("每日總指標", "AT8") != fmt.Sprint(*rep.Days[0].ShortDelta1) || formula("每日總指標", "AT8") != "" {
		t.Errorf("the first row's day-over-day change is a value: %q %q", get("每日總指標", "AT8"), formula("每日總指標", "AT8"))
	}
	if !strings.Contains(get("每日總指標", "A3"), "資料至"+strings.ReplaceAll(rep.AsOf, "-", "/")) {
		t.Errorf("A3 %q", get("每日總指標", "A3"))
	}
	tables := map[string]string{}
	for _, sheet := range []string{"每日總指標", "大回檔驗收", "反轉守底驗收"} {
		ts, _ := f.GetTables(sheet)
		for _, x := range ts {
			tables[x.Name] = x.Range
		}
	}
	ws, fs, ns := max(len(rep.Waves), 1), max(len(rep.Families), 1), max(len(rep.Notices), 1)
	want := map[string]string{
		"每日四狀態與籌碼": fmt.Sprintf("A7:AV%d", n),
		"大回檔母波":    fmt.Sprintf("A14:M%d", 14+ws),
		"去重警報家族":   fmt.Sprintf("A%d:M%d", 27+ws-2, 27+ws-2+fs),
		"全部反轉守底提醒": fmt.Sprintf("A25:AD%d", 25+ns),
	}
	for name, ref := range want {
		if tables[name] != ref {
			t.Errorf("table %s is %s, want %s", name, tables[name], ref)
		}
	}
	if got := formula("大回檔驗收", "C8"); got != fmt.Sprintf("COUNT(A15:A%d)", 14+ws) {
		t.Errorf("C8 %s", got)
	}
	if got := formula("大回檔驗收", "B9"); got != fmt.Sprintf(`COUNTIFS(G%d:G%d,"命中15%%")`, 28+ws-2, 27+ws-2+fs) {
		t.Errorf("B9 %s", got)
	}
	if got := formula("反轉守底驗收", "C8"); !strings.Contains(got, fmt.Sprintf("$A$26:$A$%d", 25+ns)) {
		t.Errorf("notice C8 %s", got)
	}
	// Rows below a block move with it. This report ends before 12/01, so the
	// 12/1 worked example is left out.
	shift := ns - 2
	if got := get("反轉守底驗收", fmt.Sprintf("A%d", 55+shift)); !strings.HasPrefix(got, "原提醒B欄") {
		t.Errorf("moved note %q", got)
	}
	for row := 55 + shift; row <= 70+shift; row++ {
		if strings.Contains(get("反轉守底驗收", fmt.Sprintf("A%d", row)), "鎖定收盤低點") {
			t.Errorf("the 12/1 example stays in a %s report", rep.AsOf)
		}
	}
	// A later report keeps the example, and its formula follows its row.
	later := *rep
	later.AsOf = "2026-12-04"
	out2, e := FillWorkbook(template, &later, WorkbookInfo{Through: FrozenThrough, Generated: time.Now()})
	if e != nil {
		t.Fatal(e)
	}
	g, _ := excelize.OpenReader(bytes.NewReader(out2), excelize.Options{RawCellValue: true})
	if got, _ := g.GetCellFormula("反轉守底驗收", fmt.Sprintf("C%d", 61+shift)); got != fmt.Sprintf("A%d*1.15", 61+shift) {
		t.Errorf("moved example formula %q", got)
	}
	// Notes tied to the template's date are rewritten for the report date.
	date := strings.ReplaceAll(rep.AsOf, "-", "/")
	for sheet, cell := range map[string]string{"大回檔驗收": fmt.Sprintf("A%d", 23+ws-2), "反轉守底驗收": "A4", "今日總覽": "B36", "條件取捨": "B3"} {
		if !strings.Contains(get(sheet, cell), date) {
			t.Errorf("%s %s %q", sheet, cell, get(sheet, cell))
		}
	}
	if !strings.Contains(formula("今日總覽", "B41"), "大回檔驗收!B8") {
		t.Errorf("B41 %s", formula("今日總覽", "B41"))
	}
	// Excel recalculates on opening; the stale calculation chain is gone.
	r, _ := openPackage(out)
	if !strings.Contains(string(r.parts["xl/workbook.xml"]), `fullCalcOnLoad="1"`) || r.parts["xl/calcChain.xml"] != nil {
		t.Error("recalculation on open not requested")
	}
}

func TestFillWorkbookRejectsOtherFiles(t *testing.T) {
	if _, e := FillWorkbook([]byte("not a workbook"), &Report{}, WorkbookInfo{}); e == nil {
		t.Error("accepted a non-xlsx file")
	}
	f := excelize.NewFile()
	var buf bytes.Buffer
	f.Write(&buf)
	if _, e := FillWorkbook(buf.Bytes(), &Report{}, WorkbookInfo{}); e == nil || !strings.Contains(e.Error(), "工作表") {
		t.Errorf("accepted a workbook without the R4 sheets: %v", e)
	}
}

func TestRemapFormulaSkipsStringsAndFunctions(t *testing.T) {
	got := remapFormula(`IF(LOG10(A5)>0,"B5 不變",SUM($C$5:C9))`, func(row int, end, absolute bool) int { return row + 10 })
	if got != `IF(LOG10(A15)>0,"B5 不變",SUM($C$15:C19))` {
		t.Errorf("%s", got)
	}
}

func TestGroupedMatchesPythonFormat(t *testing.T) {
	for _, c := range []struct {
		v    float64
		d    int
		want string
	}{{2185.9928008, 2, "2,185.99"}, {-6592, 0, "-6,592"}, {0.005, 2, "0.01"}, {1234567.891, 2, "1,234,567.89"}, {999, 0, "999"}} {
		if got := grouped(c.v, c.d); got != c.want {
			t.Errorf("grouped(%v,%d) = %s, want %s", c.v, c.d, got, c.want)
		}
	}
	if signed(0) != "+0" || signed(2892) != "+2,892" || signed(-6592) != "-6,592" {
		t.Error("signed")
	}
}
