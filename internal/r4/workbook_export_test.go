package r4

import (
	"bytes"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
)

// The workbook export is compared with the user's accepted workbook
// (R4_WORKBOOK) cell by cell: the generator must rebuild every daily row the
// accepted workbook holds, and the recalculated acceptance sheets must equal
// the accepted ones as of their own dates (大回檔驗收 11/30, 反轉守底驗收 12/01).

func exportAsOf(t *testing.T, h *Handoff, template []byte, asOf string, all bool) []byte {
	t.Helper()
	var rows []Row
	for _, r := range h.Rows {
		if r.Date <= asOf {
			rows = append(rows, r)
		}
	}
	res, e := Compute(rows)
	if e != nil {
		t.Fatal(e)
	}
	rep, e := res.Report(h.Labels)
	if e != nil {
		t.Fatal(e)
	}
	out, e := FillWorkbook(template, rep, WorkbookInfo{Through: FrozenThrough, Generated: time.Now(), generateAll: all})
	if e != nil {
		t.Fatal(e)
	}
	return out
}

func openBook(t *testing.T, b []byte) *excelize.File {
	t.Helper()
	f, e := excelize.OpenReader(bytes.NewReader(b), excelize.Options{RawCellValue: true})
	if e != nil {
		t.Fatal(e)
	}
	return f
}

func sameValue(a, b string) bool {
	if a == b {
		return true
	}
	x, e1 := strconv.ParseFloat(a, 64)
	y, e2 := strconv.ParseFloat(b, 64)
	// The accepted workbook carries a few values one unit off in the last
	// place from how it was produced (e.g. -67.872723680000007).
	return e1 == nil && e2 == nil && math.Abs(x-y) <= 1e-12*math.Max(math.Abs(x), math.Abs(y))
}

// compareRange reports cells that differ in value or formula.
func compareRange(t *testing.T, want, got *excelize.File, wantSheet, gotSheet string, fromRow, toRow, gotFrom int, cols []string, skip func(col string, row int) bool) int {
	t.Helper()
	diffs := 0
	for r := fromRow; r <= toRow; r++ {
		g := gotFrom + r - fromRow
		for _, col := range cols {
			if skip != nil && skip(col, r) {
				continue
			}
			wc, gc := fmt.Sprintf("%s%d", col, r), fmt.Sprintf("%s%d", col, g)
			wv, _ := want.GetCellValue(wantSheet, wc)
			gv, _ := got.GetCellValue(gotSheet, gc)
			wf, _ := want.GetCellFormula(wantSheet, wc)
			gf, _ := got.GetCellFormula(gotSheet, gc)
			// A template formula outside the regenerated rows keeps no
			// calculated value: Excel recalculates it on opening.
			stale := gf != "" && gv == ""
			if !stale && !sameValue(wv, gv) || strings.TrimPrefix(wf, "=") != strings.TrimPrefix(shiftFormula(gf, g, r), "=") {
				diffs++
				if diffs <= 15 {
					t.Errorf("%s %s: accepted %q %q, export %q %q", wantSheet, wc, wv, wf, gv, gf)
				}
			}
		}
	}
	return diffs
}

func columns(last string) []string {
	var out []string
	for i := 1; i <= colNumber(last); i++ {
		out = append(out, colName(i))
	}
	return out
}

func TestWorkbookExportMatchesAcceptedWorkbook(t *testing.T) {
	h := loadHandoff(t)
	path := os.Getenv("R4_WORKBOOK")
	if path == "" {
		t.Skip("R4_WORKBOOK is not set")
	}
	template, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	want := openBook(t, template)

	// Every daily row regenerated through 12/04.
	daily := openBook(t, exportAsOf(t, h, template, FrozenThrough, true))
	provenance := map[string]bool{"AO": true, "AP": true, "AQ": true, "AR": true, "AS": true, "BO": true, "BP": true, "BQ": true, "BR": true, "BS": true, "BT": true}
	n := compareRange(t, want, daily, "每日總指標", "每日總指標", 8, 2178, 8, columns("BT"), func(col string, row int) bool {
		// Source columns are provenance, not calculation. The notes of the
		// last eight accepted days were rewritten by hand, and the last three
		// rows were appended by hand: no lock kind and other formula wording.
		return provenance[col] || col == "H" && row >= 2171 ||
			row >= 2176 && (col == "N" || col == "AF" || col == "AT" || col == "AU")
	})
	if n != 0 {
		t.Errorf("the generator differs from the accepted daily rows in %d cells", n)
	}
	t.Logf("每日總指標: %d differing cells in 2,171 rows × 61 columns", n)

	waves := openBook(t, exportAsOf(t, h, template, "2026-11-30", false))
	n = compareRange(t, want, waves, "大回檔驗收", "大回檔驗收", 14, 21, 14, columns("M"), nil)
	n += compareRange(t, want, waves, "大回檔驗收", "大回檔驗收", 27, 46, 27, columns("M"), nil)
	n += compareRange(t, want, waves, "大回檔驗收", "大回檔驗收", 7, 9, 7, columns("E"), nil)
	t.Logf("大回檔驗收 as of 11/30: %d differing cells", n)
	if n != 0 {
		t.Errorf("大回檔驗收 differs in %d cells", n)
	}

	notices := openBook(t, exportAsOf(t, h, template, "2026-12-01", false))
	n = compareRange(t, want, notices, "反轉守底驗收", "反轉守底驗收", 25, 52, 25, columns("AD"), func(col string, _ int) bool {
		return col == "AA" // the accepted ledger dated hold windows 11/30, the rest 12/01
	})
	n += compareRange(t, want, notices, "反轉守底驗收", "反轉守底驗收", 7, 21, 7, columns("I"), nil)
	t.Logf("反轉守底驗收 as of 12/01: %d differing cells", n)
	if n != 0 {
		t.Errorf("反轉守底驗收 differs in %d cells", n)
	}

	// The current export keeps the accepted rows and opens cleanly.
	full := exportAsOf(t, h, template, FrozenThrough, false)
	if out := os.Getenv("R4_WORKBOOK_OUT"); out != "" {
		os.WriteFile(out, full, 0o644)
	}
	current := openBook(t, full)
	n = compareRange(t, want, current, "每日總指標", "每日總指標", 8, 2178, 8, columns("BT"), nil)
	if n != 0 {
		t.Errorf("the accepted daily rows changed in %d cells", n)
	}
}

// extend continues the accepted history with synthetic trading days.
func extend(rows []Row, days int, seed uint64) []Row {
	tail := synthetic(days+40, seed)[40:]
	last := rows[len(rows)-1]
	scale := last.Close / tail[0].Close
	d, _ := time.Parse("2006-01-02", last.Date)
	out := append([]Row{}, rows...)
	for _, r := range tail {
		d = d.AddDate(0, 0, 1)
		for d.Weekday() == time.Saturday || d.Weekday() == time.Sunday {
			d = d.AddDate(0, 0, 1)
		}
		price := func(v float64) float64 { return math.Round(v*scale*100) / 100 }
		r.Date, r.Open, r.High, r.Low, r.Close = d.Format("2006-01-02"), price(r.Open), price(r.High), price(r.Low), price(r.Close)
		r.High = math.Max(r.High, math.Max(r.Open, r.Close))
		r.Low = math.Min(r.Low, math.Min(r.Open, r.Close))
		out = append(out, r)
	}
	return out
}

func tableRef(t *testing.T, f *excelize.File, sheet, name string) string {
	t.Helper()
	tables, e := f.GetTables(sheet)
	if e != nil {
		t.Fatal(e)
	}
	for _, x := range tables {
		if x.Name == name {
			return x.Range
		}
	}
	t.Fatalf("no table %s", name)
	return ""
}

func TestWorkbookExportGrowsAndShrinks(t *testing.T) {
	h := loadHandoff(t)
	path := os.Getenv("R4_WORKBOOK")
	if path == "" {
		t.Skip("R4_WORKBOOK is not set")
	}
	template, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	// 120 later days, with sources for each.
	rows := extend(h.Rows, 120, 11)
	res, e := Compute(rows)
	if e != nil {
		t.Fatal(e)
	}
	rep, e := res.Report(h.Labels)
	if e != nil {
		t.Fatal(e)
	}
	sources := map[string]map[string]string{}
	for _, r := range rows[len(h.Rows):] {
		sources[r.Date] = map[string]string{"taiex": "本站加權指數正式日線", "marketCap": "證交所首頁"}
	}
	out, e := FillWorkbook(template, rep, WorkbookInfo{Sources: sources, Through: FrozenThrough, Generated: time.Now()})
	if e != nil {
		t.Fatal(e)
	}
	if p := os.Getenv("R4_WORKBOOK_GROWN"); p != "" {
		os.WriteFile(p, out, 0o644)
	}
	f := openBook(t, out)
	last := 7 + len(rep.Days)
	if v, _ := f.GetCellValue("每日總指標", fmt.Sprintf("A%d", last)); serialDate(v) != rows[len(rows)-1].Date {
		t.Fatalf("last daily row %d is %s", last, v)
	}
	if got := tableRef(t, f, "每日總指標", "每日四狀態與籌碼"); got != fmt.Sprintf("A7:AV%d", last) {
		t.Errorf("daily table %s", got)
	}
	k := len(rep.Days) - 1
	d := rep.Days[k]
	cell := func(col string) string {
		v, _ := f.GetCellValue("每日總指標", fmt.Sprintf("%s%d", col, 8+k))
		return v
	}
	if cell("BJ") != d.R4.MainReading || cell("AO") != "本站加權指數正式日線" || cell("BO") != "證交所首頁" || cell("H") != d.Notes {
		t.Errorf("generated row: %q %q %q", cell("BJ"), cell("AO"), cell("BO"))
	}
	if fm, _ := f.GetCellFormula("每日總指標", fmt.Sprintf("AT%d", 8+k)); !strings.Contains(fm, fmt.Sprintf("P%d-P%d", 8+k, 7+k)) {
		t.Errorf("AT formula %s", fm)
	}
	// The acceptance tables follow the recalculated lists.
	ws, fs, ns := len(rep.Waves), len(rep.Families), len(rep.Notices)
	t.Logf("%d waves, %d families, %d notices through %s", ws, fs, ns, rep.AsOf)
	waveRef := tableRef(t, f, "大回檔驗收", "大回檔母波")
	familyRef := tableRef(t, f, "大回檔驗收", "去重警報家族")
	if waveRef != fmt.Sprintf("A14:M%d", 14+ws) || familyRef != fmt.Sprintf("A%d:M%d", 27+ws-7, 27+ws-7+fs) {
		t.Errorf("wave table %s, family table %s", waveRef, familyRef)
	}
	if fm, _ := f.GetCellFormula("大回檔驗收", "C8"); fm != fmt.Sprintf("COUNT(A15:A%d)", 14+ws) {
		t.Errorf("C8 %s", fm)
	}
	if fm, _ := f.GetCellFormula("大回檔驗收", "B9"); !strings.Contains(fm, fmt.Sprintf("G%d:G%d", 28+ws-7, 27+ws-7+fs)) {
		t.Errorf("B9 %s", fm)
	}
	if got := tableRef(t, f, "反轉守底驗收", "全部反轉守底提醒"); got != fmt.Sprintf("A25:AD%d", 25+ns) {
		t.Errorf("notice table %s", got)
	}
	if fm, _ := f.GetCellFormula("反轉守底驗收", "C8"); !strings.Contains(fm, fmt.Sprintf("$A$26:$A$%d", 25+ns)) {
		t.Errorf("notice C8 %s", fm)
	}
	cf, _ := f.GetConditionalFormats("反轉守底驗收")
	found := false
	for ref := range cf {
		found = found || ref == fmt.Sprintf("L26:L%d", 25+ns)
	}
	if !found {
		t.Errorf("conditional formats %v", cf)
	}

	// An early date keeps a prefix of the accepted rows only.
	early := exportAsOf(t, h, template, "2019-06-28", false)
	if p := os.Getenv("R4_WORKBOOK_EARLY"); p != "" {
		os.WriteFile(p, early, 0o644)
	}
	g := openBook(t, early)
	rowsLeft, _ := g.GetRows("每日總指標")
	lastDate, _ := g.GetCellValue("每日總指標", fmt.Sprintf("A%d", len(rowsLeft)))
	if serialDate(lastDate) != "2019-06-28" {
		t.Errorf("early export ends on %s (%d rows)", serialDate(lastDate), len(rowsLeft))
	}
	comments, _ := g.GetComments("每日總指標")
	for _, c := range comments {
		if _, row, _ := excelize.CellNameToCoordinates(c.Cell); row > len(rowsLeft) {
			t.Errorf("comment left on %s", c.Cell)
		}
	}
	if text, _ := g.GetCellValue("反轉守底驗收", "A60"); strings.Contains(text, "鎖定收盤低點") {
		t.Errorf("the 12/1 example stays in a 2019 export")
	}
}
