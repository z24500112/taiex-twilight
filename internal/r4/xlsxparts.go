package r4

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Low-level helpers for filling the accepted workbook in place: the package
// parts, rows and cells of a worksheet, cell references and formulas.

type xlsxPackage struct {
	names []string
	parts map[string][]byte
}

func openPackage(b []byte) (*xlsxPackage, error) {
	z, e := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if e != nil {
		return nil, fmt.Errorf("範本不是有效的 Excel 檔：%w", e)
	}
	p := &xlsxPackage{parts: map[string][]byte{}}
	for _, f := range z.File {
		rc, e := f.Open()
		if e != nil {
			return nil, e
		}
		data, e := io.ReadAll(rc)
		rc.Close()
		if e != nil {
			return nil, e
		}
		p.names = append(p.names, f.Name)
		p.parts[f.Name] = data
	}
	return p, nil
}

func (p *xlsxPackage) remove(name string) {
	delete(p.parts, name)
	for i, n := range p.names {
		if n == name {
			p.names = append(p.names[:i], p.names[i+1:]...)
			return
		}
	}
}

func (p *xlsxPackage) bytes() ([]byte, error) {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, n := range p.names {
		f, e := w.CreateHeader(&zip.FileHeader{Name: n, Method: zip.Deflate, Modified: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)})
		if e != nil {
			return nil, e
		}
		if _, e = f.Write(p.parts[n]); e != nil {
			return nil, e
		}
	}
	if e := w.Close(); e != nil {
		return nil, e
	}
	return buf.Bytes(), nil
}

var (
	attrPattern  = regexp.MustCompile(`([\w:]+)="([^"]*)"`)
	rowPattern   = regexp.MustCompile(`(?s)<row ([^>]*?)(?:/>|>(.*?)</row>)`)
	cellPattern  = regexp.MustCompile(`(?s)<c ([^>]*?)(?:/>|>(.*?)</c>)`)
	refPattern   = regexp.MustCompile(`^([A-Z]{1,3})(\d+)$`)
	siPattern    = regexp.MustCompile(`(?s)<si>(.*?)</si>`)
	tTextPattern = regexp.MustCompile(`(?s)<t[^>]*>(.*?)</t>`)
)

func attr(attrs, name string) string {
	for _, m := range attrPattern.FindAllStringSubmatch(attrs, -1) {
		if m[1] == name {
			return m[2]
		}
	}
	return ""
}

func setAttr(attrs, name, value string) string {
	re := regexp.MustCompile(`\b` + regexp.QuoteMeta(name) + `="[^"]*"`)
	if re.MatchString(attrs) {
		return re.ReplaceAllString(attrs, name+`="`+value+`"`)
	}
	return attrs + ` ` + name + `="` + value + `"`
}

func dropAttr(attrs, name string) string {
	return strings.TrimSpace(regexp.MustCompile(`\s*\b`+regexp.QuoteMeta(name)+`="[^"]*"`).ReplaceAllString(attrs, ""))
}

// colNumber converts "AB" to 28.
func colNumber(col string) int {
	n := 0
	for _, ch := range col {
		n = n*26 + int(ch-'A'+1)
	}
	return n
}

func colName(n int) string {
	s := ""
	for n > 0 {
		n--
		s = string(rune('A'+n%26)) + s
		n /= 26
	}
	return s
}

func splitRef(ref string) (string, int) {
	m := refPattern.FindStringSubmatch(ref)
	if m == nil {
		return "", 0
	}
	n, _ := strconv.Atoi(m[2])
	return m[1], n
}

type xcell struct {
	col   string
	attrs string // without r
	inner string
	empty bool
}

type xrow struct {
	num   int
	attrs string // without r
	cells []xcell
}

// sheetXML is a worksheet split around its sheetData.
type sheetXML struct {
	head, tail string
	rows       []xrow
}

func parseSheet(b []byte) (*sheetXML, error) {
	s := string(b)
	start, end := strings.Index(s, "<sheetData>"), strings.Index(s, "</sheetData>")
	if start < 0 || end < 0 {
		if i := strings.Index(s, "<sheetData/>"); i >= 0 {
			return &sheetXML{head: s[:i], tail: s[i+len("<sheetData/>"):]}, nil
		}
		return nil, fmt.Errorf("工作表格式不明")
	}
	sh := &sheetXML{head: s[:start], tail: s[end+len("</sheetData>"):]}
	for _, m := range rowPattern.FindAllStringSubmatch(s[start+len("<sheetData>"):end], -1) {
		num, _ := strconv.Atoi(attr(m[1], "r"))
		row := xrow{num: num, attrs: dropAttr(m[1], "r")}
		for _, c := range cellPattern.FindAllStringSubmatch(m[2], -1) {
			col, _ := splitRef(attr(c[1], "r"))
			row.cells = append(row.cells, xcell{col: col, attrs: dropAttr(c[1], "r"), inner: c[2], empty: c[2] == ""})
		}
		sh.rows = append(sh.rows, row)
	}
	return sh, nil
}

func (r xrow) cell(col string) *xcell {
	for i := range r.cells {
		if r.cells[i].col == col {
			return &r.cells[i]
		}
	}
	return nil
}

func (sh *sheetXML) row(num int) *xrow {
	for i := range sh.rows {
		if sh.rows[i].num == num {
			return &sh.rows[i]
		}
	}
	return nil
}

func (sh *sheetXML) bytes() []byte {
	var b strings.Builder
	b.WriteString(sh.head)
	b.WriteString("<sheetData>")
	sort.SliceStable(sh.rows, func(i, j int) bool { return sh.rows[i].num < sh.rows[j].num })
	for _, r := range sh.rows {
		writeRow(&b, r)
	}
	b.WriteString("</sheetData>")
	b.WriteString(sh.tail)
	return []byte(b.String())
}

func writeRow(b *strings.Builder, r xrow) {
	fmt.Fprintf(b, `<row r="%d"`, r.num)
	if a := dropAttr(r.attrs, "spans"); a != "" {
		b.WriteString(" " + a)
	}
	if len(r.cells) == 0 {
		b.WriteString("/>")
		return
	}
	b.WriteString(">")
	sort.SliceStable(r.cells, func(i, j int) bool { return colNumber(r.cells[i].col) < colNumber(r.cells[j].col) })
	for _, c := range r.cells {
		fmt.Fprintf(b, `<c r="%s%d"`, c.col, r.num)
		if c.attrs != "" {
			b.WriteString(" " + c.attrs)
		}
		if c.empty {
			b.WriteString("/>")
			continue
		}
		b.WriteString(">" + c.inner + "</c>")
	}
	b.WriteString("</row>")
}

// sharedStrings reads the template's string table (rich text flattened).
func sharedStrings(b []byte) []string {
	var out []string
	for _, m := range siPattern.FindAllStringSubmatch(string(b), -1) {
		var s strings.Builder
		for _, t := range tTextPattern.FindAllStringSubmatch(m[1], -1) {
			s.WriteString(unescape(t[1]))
		}
		out = append(out, s.String())
	}
	return out
}

func unescape(s string) string {
	var v string
	if e := xml.Unmarshal([]byte("<t>"+s+"</t>"), &v); e == nil {
		return v
	}
	return s
}

func escapeText(s string) string {
	var b bytes.Buffer
	xml.EscapeText(&b, []byte(s))
	return b.String()
}

var valuePattern = regexp.MustCompile(`(?s)<v>(.*?)</v>`)

// text is a cell's displayed text: a shared, inline or formula string, or a number.
func (c *xcell) text(strs []string) string {
	if c == nil {
		return ""
	}
	v := ""
	if m := valuePattern.FindStringSubmatch(c.inner); m != nil {
		v = unescape(m[1])
	}
	switch attr(c.attrs, "t") {
	case "s":
		if i, e := strconv.Atoi(v); e == nil && i < len(strs) {
			return strs[i]
		}
	case "inlineStr":
		var s strings.Builder
		for _, t := range tTextPattern.FindAllStringSubmatch(c.inner, -1) {
			s.WriteString(unescape(t[1]))
		}
		return s.String()
	}
	return v
}

var excelEpoch = time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC)

func serial(date string) float64 {
	t, _ := time.Parse("2006-01-02", date)
	return t.Sub(excelEpoch).Hours() / 24
}

func serialDate(v string) string {
	f, e := strconv.ParseFloat(v, 64)
	if e != nil {
		return ""
	}
	return excelEpoch.Add(time.Duration(f*24) * time.Hour).Format("2006-01-02")
}

// Cell builders. style is the template's s attribute.

func numberCell(col, style string, v float64) xcell {
	return xcell{col: col, attrs: styleAttr(style), inner: "<v>" + strconv.FormatFloat(v, 'f', -1, 64) + "</v>"}
}

func textCell(col, style, s string) xcell {
	if s == "" {
		return blankCell(col, style)
	}
	space := ""
	if strings.TrimSpace(s) != s {
		space = ` xml:space="preserve"`
	}
	return xcell{col: col, attrs: strings.TrimSpace(styleAttr(style) + ` t="inlineStr"`), inner: "<is><t" + space + ">" + escapeText(s) + "</t></is>"}
}

func dateCell(col, style, date string) xcell {
	if date == "" {
		return blankCell(col, style)
	}
	return numberCell(col, style, serial(date))
}

func blankCell(col, style string) xcell {
	return xcell{col: col, attrs: styleAttr(style), empty: true}
}

// formulaCell holds a formula and its calculated value (a float64, an int,
// or a string).
func formulaCell(col, style, formula string, value any) xcell {
	c := xcell{col: col, attrs: styleAttr(style)}
	f := "<f>" + escapeText(formula) + "</f>"
	switch v := value.(type) {
	case string:
		c.attrs = strings.TrimSpace(c.attrs + ` t="str"`)
		c.inner = f + "<v>" + escapeText(v) + "</v>"
	case float64:
		c.inner = f + "<v>" + strconv.FormatFloat(v, 'f', -1, 64) + "</v>"
	case int:
		c.inner = f + "<v>" + strconv.Itoa(v) + "</v>"
	case int64:
		c.inner = f + "<v>" + strconv.FormatInt(v, 10) + "</v>"
	default:
		c.inner = f
	}
	return c
}

func styleAttr(style string) string {
	if style == "" {
		return ""
	}
	return `s="` + style + `"`
}

// Formula references -------------------------------------------------------

var formulaRef = regexp.MustCompile(`(\$?)([A-Z]{1,3})(\$?)(\d+)`)

// remapFormula rewrites cell references outside string literals. mapRow
// receives each row number, whether it is the end of a range and whether
// the row is absolute ($), and returns the new row.
func remapFormula(f string, mapRow func(row int, end, absolute bool) int) string {
	var b strings.Builder
	inString := false
	segment := strings.Builder{}
	flush := func() {
		s := segment.String()
		segment.Reset()
		idx := formulaRef.FindAllStringSubmatchIndex(s, -1)
		last := 0
		for _, m := range idx {
			start, stop := m[0], m[1]
			// Skip function names (followed by "(") and longer identifiers.
			if stop < len(s) && (s[stop] == '(' || isWord(s[stop])) || start > 0 && (isWord(s[start-1]) || s[start-1] == '!') && s[start-1] != '$' {
				continue
			}
			row, _ := strconv.Atoi(s[m[8]:m[9]])
			end := start > 0 && s[start-1] == ':'
			absolute := s[m[6]:m[7]] == "$"
			b.WriteString(s[last:m[8]])
			b.WriteString(strconv.Itoa(mapRow(row, end, absolute)))
			last = stop
		}
		b.WriteString(s[last:])
	}
	for _, ch := range f {
		if ch == '"' {
			if !inString {
				flush()
			}
			inString = !inString
			b.WriteRune(ch)
			continue
		}
		if inString {
			b.WriteRune(ch)
		} else {
			segment.WriteRune(ch)
		}
	}
	flush()
	return b.String()
}

func isWord(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '.'
}

var formulaElement = regexp.MustCompile(`(?s)<f([^>]*)>(.*?)</f>`)

// formulaText is the formula of a cell that carries one ("" for shared dependents).
func (c *xcell) formulaText() string {
	if c == nil {
		return ""
	}
	if m := formulaElement.FindStringSubmatch(c.inner); m != nil {
		return unescape(m[2])
	}
	return ""
}

// remapCell rewrites a cell's formula and shared formula range.
func remapCell(c *xcell, mapRow func(row int, end, absolute bool) int) {
	c.inner = formulaElement.ReplaceAllStringFunc(c.inner, func(s string) string {
		m := formulaElement.FindStringSubmatch(s)
		attrs := m[1]
		if ref := attr(attrs, "ref"); ref != "" {
			attrs = " " + strings.TrimSpace(setAttr(attrs, "ref", remapRange(ref, mapRow)))
		}
		return "<f" + attrs + ">" + escapeText(remapFormula(unescape(m[2]), mapRow)) + "</f>"
	})
}

// remapRange rewrites "A1:B9" or a space-separated list of ranges.
func remapRange(ref string, mapRow func(row int, end, absolute bool) int) string {
	var parts []string
	for _, r := range strings.Fields(ref) {
		a, b, isRange := strings.Cut(r, ":")
		ca, ra := splitRef(a)
		out := fmt.Sprintf("%s%d", ca, mapRow(ra, false, false))
		if isRange {
			cb, rb := splitRef(b)
			out += fmt.Sprintf(":%s%d", cb, mapRow(rb, true, false))
		}
		parts = append(parts, out)
	}
	return strings.Join(parts, " ")
}
