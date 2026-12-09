package r4

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

// FillWorkbook writes a report into the accepted R4 workbook, which serves
// as the template: its styles, notes and formulas stay; 每日總指標 keeps the
// template's own rows for the days it holds and gains generated rows for
// later days; 大回檔驗收 and 反轉守底驗收 are recalculated as of the report
// date. The data blocks are found through the template's Excel tables.
func FillWorkbook(template []byte, rep *Report, info WorkbookInfo) ([]byte, error) {
	pkg, e := openPackage(template)
	if e != nil {
		return nil, e
	}
	wb := &workbook{pkg: pkg, rep: rep, info: info}
	if e = wb.locate(); e != nil {
		return nil, e
	}
	wb.strs = sharedStrings(pkg.parts["xl/sharedStrings.xml"])
	steps := []func() error{wb.fillDaily, wb.fillWaves, wb.fillNotices, wb.fillOverview, wb.fillChoices, wb.finish}
	for _, step := range steps {
		if e = step(); e != nil {
			return nil, e
		}
	}
	return pkg.bytes()
}

// WorkbookInfo is what the workbook states about its data.
type WorkbookInfo struct {
	// Sources holds, by date, where each input of a day after the accepted
	// history came from (keys taiex, foreignCash, txOI, margin, otc, marketCap).
	Sources map[string]map[string]string
	// Through is the last day of the accepted history the template holds.
	Through   string
	Generated time.Time
	// generateAll writes every daily row from the report, even the days the
	// template holds (for comparing the generator with the template).
	generateAll bool
}

type workbook struct {
	pkg    *xlsxPackage
	rep    *Report
	info   WorkbookInfo
	strs   []string
	sheets map[string]string // name → part
	tables map[string]*xtable
}

type xtable struct {
	part  string
	sheet string
	ref   string
}

var (
	sheetTag     = regexp.MustCompile(`<sheet [^>]*>`)
	relTag       = regexp.MustCompile(`<Relationship [^>]*>`)
	tableHead    = regexp.MustCompile(`<table [^>]*>`)
	refAttr      = regexp.MustCompile(`\bref="([^"]+)"`)
	dimension    = regexp.MustCompile(`<dimension ref="([^"]+)"/>`)
	sqrefPattern = regexp.MustCompile(`sqref="([^"]+)"`)
	cfFormula    = regexp.MustCompile(`(?s)<formula>(.*?)</formula>`)
)

type rel struct{ id, kind, target string }

func relations(b []byte) []rel {
	var out []rel
	for _, m := range relTag.FindAllString(string(b), -1) {
		out = append(out, rel{attr(m, "Id"), attr(m, "Type"), attr(m, "Target")})
	}
	return out
}

// partPath resolves a relationship target against the folder of its source.
func partPath(folder, target string) string {
	if strings.HasPrefix(target, "/") {
		return strings.TrimPrefix(target, "/")
	}
	parts := strings.Split(folder, "/")
	for _, p := range strings.Split(target, "/") {
		if p == ".." {
			parts = parts[:len(parts)-1]
		} else {
			parts = append(parts, p)
		}
	}
	return strings.Join(parts, "/")
}

func relsOf(part string) string {
	i := strings.LastIndex(part, "/")
	return part[:i] + "/_rels/" + part[i+1:] + ".rels"
}

func (wb *workbook) locate() error {
	wb.sheets, wb.tables = map[string]string{}, map[string]*xtable{}
	targets := map[string]string{}
	for _, r := range relations(wb.pkg.parts["xl/_rels/workbook.xml.rels"]) {
		targets[r.id] = partPath("xl", r.target)
	}
	for _, m := range sheetTag.FindAllString(string(wb.pkg.parts["xl/workbook.xml"]), -1) {
		wb.sheets[unescape(attr(m, "name"))] = targets[attr(m, "r:id")]
	}
	for _, name := range []string{"今日總覽", "每日總指標", "大回檔驗收", "反轉守底驗收", "條件取捨"} {
		if wb.pkg.parts[wb.sheets[name]] == nil {
			return fmt.Errorf("範本缺少工作表「%s」", name)
		}
	}
	for name, part := range wb.sheets {
		folder := part[:strings.LastIndex(part, "/")]
		for _, r := range relations(wb.pkg.parts[relsOf(part)]) {
			if !strings.HasSuffix(r.kind, "/table") {
				continue
			}
			tp := partPath(folder, r.target)
			head := tableHead.FindString(string(wb.pkg.parts[tp]))
			wb.tables[attr(head, "name")] = &xtable{part: tp, sheet: name, ref: attr(head, "ref")}
		}
	}
	for _, name := range []string{"每日四狀態與籌碼", "大回檔母波", "去重警報家族", "全部反轉守底提醒"} {
		if wb.tables[name] == nil {
			return fmt.Errorf("範本缺少表格「%s」", name)
		}
	}
	return nil
}

// tableRows is the header row and the last row of a table.
func (t *xtable) rows() (int, int) {
	a, b, _ := strings.Cut(t.ref, ":")
	_, top := splitRef(a)
	_, bottom := splitRef(b)
	return top, bottom
}

func (wb *workbook) setTable(name, ref string) {
	t := wb.tables[name]
	t.ref = ref
	s := string(wb.pkg.parts[t.part])
	s = strings.Replace(s, tableHead.FindString(s), refAttr.ReplaceAllString(tableHead.FindString(s), `ref="`+ref+`"`), 1)
	s = regexp.MustCompile(`<autoFilter ([^>]*)ref="[^"]*"`).ReplaceAllString(s, `<autoFilter ${1}ref="`+ref+`"`)
	wb.pkg.parts[t.part] = []byte(s)
}

func (wb *workbook) sheet(name string) (*sheetXML, error) {
	return parseSheet(wb.pkg.parts[wb.sheets[name]])
}

func (wb *workbook) save(name string, sh *sheetXML) {
	wb.pkg.parts[wb.sheets[name]] = sh.bytes()
}

// styleRows are a block's first two template rows, whose styles alternate.
type styleRows [2]*xrow

func (s styleRows) pick(num int) *xrow {
	switch {
	case s[0] == nil:
		return s[1]
	case s[1] == nil || num%2 == s[0].num%2:
		return s[0]
	}
	return s[1]
}

func (s styleRows) style(num int, col string) string {
	if r := s.pick(num); r != nil {
		if c := r.cell(col); c != nil {
			return attr(c.attrs, "s")
		}
	}
	for _, r := range s {
		if r != nil {
			if c := r.cell(col); c != nil {
				return attr(c.attrs, "s")
			}
		}
	}
	return ""
}

// row builds an output row with the template row's height and format;
// a template block without sample rows gives plain rows.
func (s styleRows) row(num int, cells []xcell) xrow {
	attrs := ""
	if r := s.pick(num); r != nil {
		attrs = r.attrs
	}
	return xrow{num: num, attrs: attrs, cells: cells}
}

func copyRow(r *xrow) *xrow {
	if r == nil {
		return nil
	}
	c := *r
	c.cells = append([]xcell(nil), r.cells...)
	return &c
}

func yesNo(b bool) string {
	if b {
		return "是"
	}
	return "否"
}

func num(col, style string, v *float64) xcell {
	if v == nil {
		return blankCell(col, style)
	}
	return numberCell(col, style, *v)
}

func whole(col, style string, v *int64) xcell {
	if v == nil {
		return blankCell(col, style)
	}
	return numberCell(col, style, float64(*v))
}

func small(col, style string, v *int) xcell {
	if v == nil {
		return blankCell(col, style)
	}
	return numberCell(col, style, float64(*v))
}

// shiftFormula moves a template formula written for row from to row to.
func shiftFormula(f string, from, to int) string {
	return remapFormula(f, func(row int, _, absolute bool) int {
		if absolute {
			return row
		}
		return row + to - from
	})
}

func patchText(r *xrow, col, text string) {
	if c := r.cell(col); c != nil {
		*c = textCell(col, attr(c.attrs, "s"), text)
		return
	}
	r.cells = append(r.cells, textCell(col, "", text))
}

func patchFormula(r *xrow, col, formula string, value any) {
	style := ""
	if c := r.cell(col); c != nil {
		style = attr(c.attrs, "s")
	}
	cell := formulaCell(col, style, formula, value)
	for i := range r.cells {
		if r.cells[i].col == col {
			r.cells[i] = cell
			return
		}
	}
	r.cells = append(r.cells, cell)
}

func displayDate(date string) string { return strings.ReplaceAll(date, "-", "/") }

var cachedValue = regexp.MustCompile(`(?s)<v>.*?</v>`)

// staleFormulas drops the template's calculated values from a row's formula
// cells: they belong to the template's own date. Excel recalculates on
// opening; a viewer that does not shows the cell empty instead of stale.
func staleFormulas(r *xrow) {
	for i := range r.cells {
		c := &r.cells[i]
		if !strings.Contains(c.inner, "<f") {
			continue
		}
		c.inner = cachedValue.ReplaceAllString(c.inner, "")
		c.attrs = dropAttr(c.attrs, "t")
	}
}

// 每日總指標 ---------------------------------------------------------------

var dailyFormulaColumns = []string{"AF", "AT", "AU", "BJ", "BK", "BL", "BM", "BN", "BS"}

func (wb *workbook) fillDaily() error {
	sh, e := wb.sheet("每日總指標")
	if e != nil {
		return e
	}
	header, _ := wb.tables["每日四狀態與籌碼"].rows()
	first := header + 1
	byDate := map[string]*xrow{}
	masters := map[string][2]any{} // column → {row, formula}
	var kept []xrow
	for i := range sh.rows {
		r := &sh.rows[i]
		if r.num < first {
			if r.num == 3 {
				patchText(r, "A", fmt.Sprintf("A:AV 為原引擎每日結果，資料至%s；AW:BN 為 R4 事件有效性與白話判讀。", displayDate(wb.rep.AsOf)))
			}
			kept = append(kept, *r)
			continue
		}
		if d := serialDate(r.cell("A").text(nil)); d != "" {
			byDate[d] = r
		}
		for _, col := range dailyFormulaColumns {
			if _, ok := masters[col]; !ok {
				if f := r.cell(col).formulaText(); f != "" {
					masters[col] = [2]any{r.num, f}
				}
			}
		}
	}
	for _, col := range dailyFormulaColumns {
		if _, ok := masters[col]; !ok {
			return fmt.Errorf("範本「每日總指標」缺少 %s 欄公式", col)
		}
	}
	styles := styleRows{copyRow(sh.row(first)), copyRow(sh.row(first + 1))}
	if styles[0] == nil {
		return fmt.Errorf("範本「每日總指標」沒有資料列")
	}
	formula := func(col string, row int) string {
		m := masters[col]
		return shiftFormula(m[1].(string), m[0].(int), row)
	}
	last := first + len(wb.rep.Days) - 1
	for k, d := range wb.rep.Days {
		n := first + k
		if t := byDate[d.Date]; t != nil && t.num == n && !wb.info.generateAll {
			kept = append(kept, *t)
			continue
		}
		kept = append(kept, styles.row(n, wb.dailyCells(d, n, first, styles, formula)))
	}
	sh.rows = kept
	// A template holding more days than the report: cut shared formulas.
	clamp := func(row int, _, _ bool) int { return min(row, last) }
	for i := range sh.rows {
		for j := range sh.rows[i].cells {
			if strings.Contains(sh.rows[i].cells[j].inner, `t="shared"`) {
				remapCell(&sh.rows[i].cells[j], clamp)
			}
		}
	}
	sh.head = dimension.ReplaceAllStringFunc(sh.head, func(s string) string {
		ref := dimension.FindStringSubmatch(s)[1]
		a, b, _ := strings.Cut(ref, ":")
		col, _ := splitRef(b)
		return fmt.Sprintf(`<dimension ref="%s:%s%d"/>`, a, col, last)
	})
	sh.tail = sqrefPattern.ReplaceAllStringFunc(sh.tail, func(s string) string {
		return `sqref="` + remapRange(sqrefPattern.FindStringSubmatch(s)[1], func(row int, end, _ bool) int {
			if end && row >= first {
				return last
			}
			return row
		}) + `"`
	})
	sh.tail = dropBeyond(sh.tail, last)
	wb.save("每日總指標", sh)
	t := wb.tables["每日四狀態與籌碼"]
	a, b, _ := strings.Cut(t.ref, ":")
	col, _ := splitRef(b)
	wb.setTable("每日四狀態與籌碼", fmt.Sprintf("%s:%s%d", a, col, last))
	return wb.dropComments("每日總指標", last)
}

var hyperlinkPattern = regexp.MustCompile(`<hyperlink ref="[A-Z]+(\d+)"[^>]*/>`)

// dropBeyond removes hyperlinks on rows after last.
func dropBeyond(tail string, last int) string {
	tail = hyperlinkPattern.ReplaceAllStringFunc(tail, func(s string) string {
		var row int
		fmt.Sscan(hyperlinkPattern.FindStringSubmatch(s)[1], &row)
		if row > last {
			return ""
		}
		return s
	})
	return strings.Replace(tail, "<hyperlinks></hyperlinks>", "", 1)
}

var (
	commentPattern = regexp.MustCompile(`(?s)<comment ref="[A-Z]+(\d+)".*?</comment>`)
	vmlShape       = regexp.MustCompile(`(?s)<v:shape .*?</v:shape>`)
	vmlRow         = regexp.MustCompile(`<x:Row>(\d+)</x:Row>`)
)

// dropComments removes the notes on rows after last.
func (wb *workbook) dropComments(sheet string, last int) error {
	part := wb.sheets[sheet]
	folder := part[:strings.LastIndex(part, "/")]
	for _, r := range relations(wb.pkg.parts[relsOf(part)]) {
		p := partPath(folder, r.target)
		switch {
		case strings.HasSuffix(r.kind, "/comments"):
			wb.pkg.parts[p] = []byte(commentPattern.ReplaceAllStringFunc(string(wb.pkg.parts[p]), func(s string) string {
				var row int
				fmt.Sscan(commentPattern.FindStringSubmatch(s)[1], &row)
				if row > last {
					return ""
				}
				return s
			}))
		case strings.HasSuffix(r.kind, "/vmlDrawing"):
			wb.pkg.parts[p] = []byte(vmlShape.ReplaceAllStringFunc(string(wb.pkg.parts[p]), func(s string) string {
				if m := vmlRow.FindStringSubmatch(s); m != nil {
					var row int
					fmt.Sscan(m[1], &row)
					if row+1 > last { // zero-based
						return ""
					}
				}
				return s
			}))
		}
	}
	return nil
}

func answerLabel(a Answer) string {
	if a.Active == nil {
		return "資料不足"
	}
	return a.Label
}

func (wb *workbook) dailyCells(d ReportDay, n, first int, s styleRows, formula func(string, int) string) []xcell {
	st := func(col string) string { return s.style(n, col) }
	src := wb.info.Sources[d.Date]
	conflict := ""
	if d.ChipConflict != nil {
		conflict = yesNo(*d.ChipConflict)
	}
	var crash *int
	if d.CrashOn != nil {
		crash = d.CrashOn
	}
	var score *int
	if d.Score != nil {
		score = d.Score
	}
	cells := []xcell{
		dateCell("A", st("A"), d.Date),
		numberCell("B", st("B"), d.Close),
		textCell("C", st("C"), d.C),
		small("D", st("D"), score),
		dateCell("E", st("E"), d.FirstWarning),
		textCell("F", st("F"), d.F),
		dateCell("G", st("G"), d.StateStart),
		textCell("H", st("H"), d.Notes),
		textCell("I", st("I"), yesNo(d.PriceEvidence)),
		dateCell("J", st("J"), d.PriceEvidenceDate),
		textCell("K", st("K"), conflict),
		dateCell("L", st("L"), d.RiskNoticeDate),
		textCell("M", st("M"), d.ScopeName),
		textCell("N", st("N"), d.LockKind),
		num("O", st("O"), d.Cash5Yi),
		whole("P", st("P"), d.Short),
		whole("Q", st("Q"), d.Long),
		whole("R", st("R"), d.NetShort),
		whole("S", st("S"), d.ShortDelta5),
		whole("T", st("T"), d.LongDelta5),
		whole("U", st("U"), d.NetShortDelta5),
		num("V", st("V"), d.MarginYi),
		num("W", st("W"), d.MarginDelta5Yi),
		num("X", st("X"), d.KnownIntradayLow),
		num("Y", st("Y"), d.LockedLow),
		num("Z", st("Z"), d.KnownClosingLow),
		dateCell("AA", st("AA"), d.ClosingLowDate),
		dateCell("AB", st("AB"), d.IntradayLowDate),
		num("AC", st("AC"), d.CashTodayYi),
		num("AD", st("AD"), d.Cash20Yi),
		num("AE", st("AE"), d.MarketCapYi),
	}
	if d.MarginShare != nil {
		cells = append(cells, formulaCell("AF", st("AF"), formula("AF", n), *d.MarginShare))
	} else {
		cells = append(cells, formulaCell("AF", st("AF"), formula("AF", n), "資料不足"))
	}
	cells = append(cells,
		num("AG", st("AG"), d.DensityReturn5),
		num("AH", st("AH"), d.OTC),
		numberCell("AI", st("AI"), float64(d.Cooldown)),
		small("AJ", st("AJ"), d.Factors[0]),
		small("AK", st("AK"), d.Factors[1]),
		small("AL", st("AL"), d.Factors[2]),
		small("AM", st("AM"), d.Factors[3]),
		textCell("AN", st("AN"), d.SourceNoticeID),
		textCell("AO", st("AO"), src["taiex"]),
		textCell("AP", st("AP"), src["foreignCash"]),
		textCell("AQ", st("AQ"), src["txOI"]),
		textCell("AR", st("AR"), src["margin"]),
		textCell("AS", st("AS"), src["otc"]),
	)
	delta := func(col string, v *int64, firstValue *int64) xcell {
		if n == first {
			return whole(col, st(col), firstValue)
		}
		if v == nil {
			return formulaCell(col, st(col), formula(col, n), "資料不足")
		}
		return formulaCell(col, st(col), formula(col, n), *v)
	}
	cells = append(cells, delta("AT", d.ShortDelta1, d.ShortDelta1), delta("AU", d.ShortDelta5Change, d.ShortDelta5Change1),
		dateCell("AV", st("AV"), d.BaseDate),
		textCell("AW", st("AW"), "完整"),
		small("AX", st("AX"), d.StateCode),
		textCell("AY", st("AY"), d.Scope),
		small("AZ", st("AZ"), crash),
		dateCell("BA", st("BA"), d.ReleaseDate),
		textCell("BB", st("BB"), d.ReleaseReason),
		dateCell("BC", st("BC"), d.ReversalDate),
		dateCell("BD", st("BD"), d.ReversalEnd),
		textCell("BE", st("BE"), d.ReversalResult),
		dateCell("BF", st("BF"), d.RebreakDate),
		dateCell("BG", st("BG"), d.RebreakEnd),
		textCell("BH", st("BH"), d.RebreakResult),
		num("BI", st("BI"), d.ReversalTarget),
		formulaCell("BJ", st("BJ"), formula("BJ", n), d.R4.MainReading),
		formulaCell("BK", st("BK"), formula("BK", n), answerLabel(d.R4.Crash)),
		formulaCell("BL", st("BL"), formula("BL", n), answerLabel(d.R4.Rebreak)),
		formulaCell("BM", st("BM"), formula("BM", n), answerLabel(d.R4.Reversal)),
	)
	if l := d.R4.ActiveLockedLow; l != nil {
		cells = append(cells, formulaCell("BN", st("BN"), formula("BN", n), l.Value))
	} else {
		cells = append(cells, formulaCell("BN", st("BN"), formula("BN", n), "無有效鎖點"))
	}
	cells = append(cells,
		textCell("BO", st("BO"), src["marketCap"]),
		textCell("BP", st("BP"), src["note"]),
		blankCell("BQ", st("BQ")),
		blankCell("BR", st("BR")),
		formulaCell("BS", st("BS"), formula("BS", n), "n.a."),
		blankCell("BT", st("BT")),
	)
	return cells
}

// Recalculated sheets ------------------------------------------------------

// block is a table's data rows in the template and in the output.
type block struct {
	start, end       int // template rows
	newStart, newEnd int
	delta            int // shift of the rows after the block
}

// layout maps template rows to output rows around regenerated blocks.
type layout []block

func newLayout(blocks [][3]int) layout {
	var out layout
	shift := 0
	for _, b := range blocks {
		n := max(b[2], 1)
		nb := block{start: b[0], end: b[1], newStart: b[0] + shift}
		nb.newEnd = nb.newStart + n - 1
		shift += n - (b[1] - b[0] + 1)
		nb.delta = shift
		out = append(out, nb)
	}
	return out
}

func (l layout) inBlock(row int) bool {
	for _, b := range l {
		if row >= b.start && row <= b.end {
			return true
		}
	}
	return false
}

func (l layout) mapRow(row int, end, _ bool) int {
	shift := 0
	for _, b := range l {
		switch {
		case row < b.start:
			return row + shift
		case row <= b.end:
			if end || row == b.end && row != b.start {
				return b.newEnd
			}
			return min(b.newStart+row-b.start, b.newEnd)
		}
		shift = b.delta
	}
	return row + shift
}

// rebuild writes a sheet with its blocks replaced by generated rows.
// patch may change a template row (by template number) before it moves;
// it returns false to drop the row.
func rebuild(sh *sheetXML, l layout, generated [][]xrow, patch func(r *xrow) bool) {
	var rows []xrow
	for _, r := range sh.rows {
		if l.inBlock(r.num) {
			continue
		}
		r := r
		r.cells = append([]xcell(nil), r.cells...)
		if patch != nil && !patch(&r) {
			continue
		}
		staleFormulas(&r)
		for j := range r.cells {
			remapCell(&r.cells[j], l.mapRow)
		}
		r.num = l.mapRow(r.num, false, false)
		rows = append(rows, r)
	}
	for _, g := range generated {
		rows = append(rows, g...)
	}
	sh.rows = rows
	sh.head = dimension.ReplaceAllStringFunc(sh.head, func(s string) string {
		return `<dimension ref="` + remapRange(dimension.FindStringSubmatch(s)[1], l.mapRow) + `"/>`
	})
	sh.tail = sqrefPattern.ReplaceAllStringFunc(sh.tail, func(s string) string {
		return `sqref="` + remapRange(sqrefPattern.FindStringSubmatch(s)[1], l.mapRow) + `"`
	})
	sh.tail = cfFormula.ReplaceAllStringFunc(sh.tail, func(s string) string {
		return "<formula>" + escapeText(remapFormula(unescape(cfFormula.FindStringSubmatch(s)[1]), l.mapRow)) + "</formula>"
	})
}

func (wb *workbook) blockRows(sh *sheetXML, table string) (int, int, styleRows) {
	header, end := wb.tables[table].rows()
	return header + 1, end, styleRows{copyRow(sh.row(header + 1)), copyRow(sh.row(header + 2))}
}

func (wb *workbook) retable(name string, l layout) {
	t := wb.tables[name]
	wb.setTable(name, remapRange(t.ref, l.mapRow))
}

func emptyRow(s styleRows, n int) []xrow {
	return []xrow{s.row(n, []xcell{textCell("A", s.style(n, "A"), "（尚無資料）")})}
}

// 大回檔驗收 ----------------------------------------------------------------

func (wb *workbook) fillWaves() error {
	sh, e := wb.sheet("大回檔驗收")
	if e != nil {
		return e
	}
	s1, e1, st1 := wb.blockRows(sh, "大回檔母波")
	s2, e2, st2 := wb.blockRows(sh, "去重警報家族")
	notes := map[string]string{}
	for _, r := range sh.rows {
		if r.num >= s2 && r.num <= e2 {
			notes[serialDate(r.cell("A").text(nil))] = r.cell("M").text(wb.strs)
		}
	}
	rep := wb.rep
	l := newLayout([][3]int{{s1, e1, len(rep.Waves)}, {s2, e2, len(rep.Families)}})
	var waves, families []xrow
	for k, w := range rep.Waves {
		n := l[0].newStart + k
		st := func(col string) string { return st1.style(n, col) }
		cells := []xcell{
			dateCell("A", st("A"), w.PeakDate), numberCell("B", st("B"), w.PeakClose),
			dateCell("C", st("C"), w.CrossDate), numberCell("D", st("D"), w.CrossClose),
			dateCell("E", st("E"), w.WarningDate), num("F", st("F"), w.WarningClose),
		}
		if w.WarningClose != nil {
			cells = append(cells, formulaCell("G", st("G"), fmt.Sprintf("1-F%d/B%d", n, n), 1-*w.WarningClose/w.PeakClose))
		} else {
			cells = append(cells, blankCell("G", st("G")))
		}
		cells = append(cells, small("H", st("H"), w.LeadSessions), textCell("I", st("I"), yesNo(w.Captured)),
			textCell("J", st("J"), yesNo(w.PriorCloseWarningOn)), dateCell("K", st("K"), w.TroughDate),
			numberCell("L", st("L"), w.TroughClose), formulaCell("M", st("M"), fmt.Sprintf("1-L%d/B%d", n, n), 1-w.TroughClose/w.PeakClose))
		waves = append(waves, st1.row(n, cells))
	}
	if len(waves) == 0 {
		waves = emptyRow(st1, l[0].newStart)
	}
	for k, f := range rep.Families {
		n := l[1].newStart + k
		st := func(col string) string { return st2.style(n, col) }
		note := ""
		switch {
		case f.Open && f.Status == "命中15%":
			note = "預測已命中；家族尚未結束"
		case f.Open && f.Status == "已晚報":
			note = "已晚報；家族尚未結束"
		case f.Open:
			note = "預測待定；家族尚未結束"
		default:
			note = notes[f.Date]
		}
		families = append(families, st2.row(n, []xcell{
			dateCell("A", st("A"), f.Date), numberCell("B", st("B"), f.Close),
			dateCell("C", st("C"), f.PeakDate), numberCell("D", st("D"), f.Peak),
			formulaCell("E", st("E"), fmt.Sprintf("1-B%d/D%d", n, n), 1-f.Close/f.Peak),
			formulaCell("F", st("F"), fmt.Sprintf("D%d*0.85", n), f.Peak*0.85),
			textCell("G", st("G"), f.Status), dateCell("H", st("H"), f.Confirmation), small("I", st("I"), f.Sessions),
			numberCell("J", st("J"), float64(f.Activations)), dateCell("K", st("K"), f.EndDate),
			textCell("L", st("L"), yesNo(f.Open)), textCell("M", st("M"), note),
		}))
	}
	if len(families) == 0 {
		families = emptyRow(st2, l[1].newStart)
	}
	captured, valid, resolved := 0, 0, 0
	for _, w := range rep.Waves {
		if w.Captured {
			captured++
		}
	}
	for _, f := range rep.Families {
		if f.Status == "命中15%" {
			valid++
		}
		if f.Status != "待定" {
			resolved++
		}
	}
	date := displayDate(rep.AsOf)
	rebuild(sh, l, [][]xrow{waves, families}, func(r *xrow) bool {
		if c := r.cell("A"); c != nil {
			switch t := c.text(wb.strs); {
			case strings.HasPrefix(t, "完整回放截止"):
				patchText(r, "A", fmt.Sprintf("完整回放截止%s。%d/%d是大回檔捕捉率，%d/%d才是去重提醒命中率；兩者不是實際交易勝率。",
					date, captured, len(rep.Waves), valid, resolved))
			case strings.HasPrefix(t, "本頁風險群存續"):
				patchText(r, "A", fmt.Sprintf("本頁依%s收盤已知資料重算；家族結束日與是否仍開啟以當日為準。", date))
			}
		}
		return true
	})
	wb.save("大回檔驗收", sh)
	wb.retable("大回檔母波", l)
	wb.retable("去重警報家族", l)
	return nil
}

// 反轉守底驗收 --------------------------------------------------------------

const templateSnapshot = "2026-12-01" // the accepted ledger's own outcome date

func (wb *workbook) fillNotices() error {
	sh, e := wb.sheet("反轉守底驗收")
	if e != nil {
		return e
	}
	start, end, styles := wb.blockRows(sh, "全部反轉守底提醒")
	notes := map[string]string{}
	for _, r := range sh.rows {
		if r.num >= start && r.num <= end {
			notes[r.cell("AD").text(wb.strs)] = r.cell("AB").text(wb.strs)
		}
	}
	rep := wb.rep
	l := newLayout([][3]int{{start, end, len(rep.Notices)}})
	var rows []xrow
	shown, sameDay, holds := 0, 0, 0
	for k, n := range rep.Notices {
		row := l[0].newStart + k
		st := func(col string) string { return styles.style(row, col) }
		if n.StateCode == StateHold {
			holds++
			if n.Displayed {
				shown++
			} else {
				sameDay++
			}
		}
		cells := []xcell{
			textCell("A", st("A"), n.StateName), dateCell("B", st("B"), n.Date), dateCell("C", st("C"), n.MotherPeak),
			textCell("D", st("D"), yesNo(n.Displayed)), textCell("E", st("E"), yesNo(n.V18Displayed)),
			textCell("F", st("F"), yesNo(n.FirstOfWave)), dateCell("G", st("G"), n.DisplayDate), textCell("H", st("H"), n.Handling),
			numberCell("I", st("I"), n.LockedLow), textCell("J", st("J"), n.LockKind), numberCell("K", st("K"), n.SignalClose),
		}
		group := func(cols [3]string, o ReportOutcome, withMature bool) {
			if !o.Applies {
				for _, c := range cols {
					cells = append(cells, textCell(c, st(c), "不適用"))
				}
				return
			}
			cells = append(cells, textCell(cols[0], st(cols[0]), o.Result), dateCell(cols[1], st(cols[1]), o.Date))
			if withMature {
				cells = append(cells, textCell(cols[2], st(cols[2]), yesNo(o.Mature)))
			} else {
				cells = append(cells, small(cols[2], st(cols[2]), o.Days))
			}
		}
		group([3]string{"L", "M", "N"}, n.Main, false)
		group([3]string{"O", "P", "Q"}, n.Two, false)
		group([3]string{"R", "S", "T"}, n.Windows[0], true)
		group([3]string{"U", "V", "W"}, n.Windows[1], true)
		group([3]string{"X", "Y", "Z"}, n.Windows[2], true)
		note, ok := notes[n.ID]
		if !ok || rep.AsOf < templateSnapshot {
			switch {
			case n.StateCode == StateHold && n.Displayed:
				note = "固定盤中低點，不下修。已知提前破底的失敗納入分母；30日守住不保證60／100日。"
			case n.StateCode == StateHold:
				note = "同日價格2優先。守底原訊號結果保留，但不算主畫面第4項接受成績。"
			default:
				note = "預測顯示被取代不刪除原驗收；同波多次提醒不是獨立市場樣本。"
			}
		}
		cells = append(cells, dateCell("AA", st("AA"), rep.AsOf), textCell("AB", st("AB"), note),
			textCell("AC", st("AC"), yesNo(n.V18First)), textCell("AD", st("AD"), n.ID))
		rows = append(rows, styles.row(row, cells))
	}
	if len(rows) == 0 {
		rows = emptyRow(styles, l[0].newStart)
	}
	date := displayDate(rep.AsOf)
	// The 12/1 worked example and its notes describe the accepted snapshot;
	// an earlier report must not show them.
	exampleFrom, exampleTo := 0, 0
	for _, r := range sh.rows {
		switch t := r.cell("A").text(wb.strs); {
		case t == "鎖定收盤低點":
			exampleFrom = r.num
		case strings.HasPrefix(t, "以上目標只用既定規則驗收"):
			exampleTo = r.num
		}
	}
	rebuild(sh, l, [][]xrow{rows}, func(r *xrow) bool {
		t := r.cell("A").text(wb.strs)
		if rep.AsOf < templateSnapshot && (strings.HasPrefix(t, "12/1已知") || strings.HasPrefix(t, "100日主顯示分母") ||
			exampleFrom > 0 && r.num >= exampleFrom && r.num <= exampleTo) {
			return false
		}
		switch {
		case strings.HasPrefix(t, "原提醒到"):
			patchText(r, "A", fmt.Sprintf("提醒與結果驗收至%s；全部原提醒保留，主成績只計接受紀錄。", date))
		case strings.HasPrefix(t, "第4項主顯示"):
			patchText(r, "A", fmt.Sprintf("第4項主顯示%d筆；另%d筆同日價格2優先，原守底%d筆另列，不混成一個勝率。", shown, sameDay, holds))
		}
		return true
	})
	wb.save("反轉守底驗收", sh)
	wb.retable("全部反轉守底提醒", l)
	return nil
}

// 今日總覽 and 條件取捨 ------------------------------------------------------

func (wb *workbook) fillOverview() error {
	sh, e := wb.sheet("今日總覽")
	if e != nil {
		return e
	}
	date := displayDate(wb.rep.AsOf)
	captured, valid, resolved := 0, 0, 0
	for _, w := range wb.rep.Waves {
		if w.Captured {
			captured++
		}
	}
	for _, f := range wb.rep.Families {
		if f.Status == "命中15%" {
			valid++
		}
		if f.Status != "待定" {
			resolved++
		}
	}
	for i := range sh.rows {
		r := &sh.rows[i]
		staleFormulas(r)
		for _, c := range r.cells {
			t := (&c).text(wb.strs)
			switch {
			case strings.HasPrefix(t, "以下為截至"):
				patchText(r, c.col, fmt.Sprintf("以下驗收依%s收盤已知資料重新計算；結果日晚於%s的提醒仍列待定。", date, date))
			case strings.HasPrefix(t, "R4 沒有宣稱勝率提高"):
				patchFormula(r, c.col, `"R4 沒有宣稱勝率提高。原"&大回檔驗收!B8&"／"&大回檔驗收!C8&"是已發生大回檔的捕捉率；每次獨立警報的命中率是"&大回檔驗收!B9&"／"&大回檔驗收!C9&"。歷史比例也不是今天會崩盤或破底的機率。"`,
					fmt.Sprintf("R4 沒有宣稱勝率提高。原%d／%d是已發生大回檔的捕捉率；每次獨立警報的命中率是%d／%d。歷史比例也不是今天會崩盤或破底的機率。", captured, len(wb.rep.Waves), valid, resolved))
			case strings.HasPrefix(t, "資料：12/02"):
				patchText(r, c.col, "資料："+wb.dataNote())
			}
		}
	}
	wb.save("今日總覽", sh)
	return nil
}

func (wb *workbook) dataNote() string {
	return fmt.Sprintf("%s 以前沿用定版 R4 歷史與原來源註記；之後每日由本站資料計算：加權、櫃買、外資現貨與融資取自本站資料庫，臺指期外資未平倉取自 FinMind，上市總市值取自證交所首頁並每日封存。缺任何必要輸入的交易日不產生判讀。",
		displayDate(wb.info.Through))
}

func (wb *workbook) fillChoices() error {
	sh, e := wb.sheet("條件取捨")
	if e != nil {
		return e
	}
	date := displayDate(wb.rep.AsOf)
	for i := range sh.rows {
		r := &sh.rows[i]
		staleFormulas(r)
		for _, c := range r.cells {
			t := (&c).text(wb.strs)
			switch {
			case strings.HasPrefix(t, "更新至"):
				patchText(r, c.col, fmt.Sprintf("定版研究依據：%s 收盤；本檔資料至%s。原 V17 條件與事件時序不改，新增資料重播，不以事後結果改門檻。", displayDate(wb.info.Through), date))
			case t == "目前三個事件的生命週期":
				patchText(r, c.col, fmt.Sprintf("定版時（%s）三個事件的生命週期", displayDate(wb.info.Through)))
			case strings.HasPrefix(t, "r1_replayed_"):
				patchText(r, c.col, fmt.Sprintf("本站引擎 %s｜完整計算%d日；匯出時間 %s。", EngineVersion, len(wb.rep.Days),
					wb.info.Generated.In(time.FixedZone("Asia/Taipei", 8*3600)).Format("2006/01/02 15:04")))
			case strings.HasPrefix(t, "原A:AV歷史截至"):
				patchText(r, c.col, wb.dataNote())
			}
		}
	}
	wb.save("條件取捨", sh)
	return nil
}

// finish asks Excel to recalculate on opening and drops the stale
// calculation chain, which lists the template's formula cells.
func (wb *workbook) finish() error {
	p := wb.pkg
	s := string(p.parts["xl/workbook.xml"])
	calc := regexp.MustCompile(`<calcPr\b[^>]*>`)
	switch {
	case calc.MatchString(s):
		s = calc.ReplaceAllStringFunc(s, func(c string) string {
			c = regexp.MustCompile(`\s*fullCalcOnLoad="[^"]*"`).ReplaceAllString(c, "")
			return strings.Replace(c, "<calcPr", `<calcPr fullCalcOnLoad="1"`, 1)
		})
	case strings.Contains(s, "<extLst"):
		s = strings.Replace(s, "<extLst", `<calcPr fullCalcOnLoad="1"/><extLst`, 1)
	default:
		s = strings.Replace(s, "</workbook>", `<calcPr fullCalcOnLoad="1"/></workbook>`, 1)
	}
	p.parts["xl/workbook.xml"] = []byte(s)
	if _, ok := p.parts["xl/calcChain.xml"]; ok {
		p.remove("xl/calcChain.xml")
		p.parts["xl/_rels/workbook.xml.rels"] = regexp.MustCompile(`<Relationship [^>]*calcChain[^>]*/>`).ReplaceAll(p.parts["xl/_rels/workbook.xml.rels"], nil)
		p.parts["[Content_Types].xml"] = regexp.MustCompile(`<Override [^>]*calcChain[^>]*/>`).ReplaceAll(p.parts["[Content_Types].xml"], nil)
	}
	return nil
}
