package provider

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/encoding/traditionalchinese"
	"twstock/internal/store"
)

// FunctionExpense is one nature of expense in a financial report's note of
// employee benefits, depreciation and amortization by function (員工福利、折舊
// 及攤銷費用依功能別彙總表), which every listed company files with its quarterly
// and annual reports: the current period's amounts in TWD charged to
// operating costs, to operating expenses and in all, for a duration in months.
// A first-quarter report has the quarter, a second or third quarter report the
// quarter and the year to date, and a fourth-quarter report only the year.
type FunctionExpense struct {
	Nature               string
	Months               int
	Cost, Expense, Total float64
}

// The natures of expense the note reports. Employee benefits are the total;
// matrix notes list them by kind and the total is their sum.
const (
	FunctionDepreciation    = "depreciation"
	FunctionAmortization    = "amortization"
	FunctionDepletion       = "depletion"
	FunctionEmployeeBenefit = "employee_benefits"
)

var (
	functionHan       = regexp.MustCompile(`([\p{Han}（）()、，])[ \t]+([\p{Han}（）()、，])`)
	functionNumber    = regexp.MustCompile(`\(\s*[\d,]+(?:\.\d+)?\s*\)|[\d,]*\d(?:\.\d+)?|[-－—]+`)
	functionRowLabel  = regexp.MustCompile(`^([^\d$(\-－—]*?)\s*((?:[$＄]?\s*(?:\(\s*[\d,]+\s*\)|[\d,]*\d|[-－—])\s*)+)$`)
	functionPeriod    = regexp.MustCompile(`\d{2,3}\s*年\s*(度|第\s*([一二三四1-4])\s*季|前\s*([二三2-3])\s*季|上半年度|(\d{1,2})\s*月\s*(?:1\s*日\s*)?至\s*(\d{1,2})\s*月(?:\s*\d{1,2}\s*日)?)`)
	functionPageNoise = regexp.MustCompile(`^(?:[-－~〜]\s*\d+\s*[-－~〜]|[（(]\s*[接承][次前]頁\s*[）)]|\d{2,3}\s*年.*|至\s*\d{1,2}\s*月\s*\d{1,2}\s*日|屬於營業|成本者|費用者|合計|性質別|功能別)$`)
)

// ParseFunctionExpenses reads the note of employee benefits, depreciation and
// amortization by function from a report's text in content order (pdftotext
// -raw). It reads the layouts the auditors use: a matrix of natures by
// function for each period (with or without non-operating or discontinued
// columns), one small table per nature whose rows are the functions and whose
// columns are the periods, and one small table per period whose columns are
// the functions. Each row must add up to its total; a note it cannot read
// yields no lines. Many quarterly reports list the natures without functions;
// they have none to read.
func ParseFunctionExpenses(text string, season int) ([]FunctionExpense, error) {
	if season < 1 || season > 4 {
		return nil, fmt.Errorf("季別應為 1 至 4：%d", season)
	}
	lines := functionLines(text)
	unit := functionUnit(text)
	totals := map[string]*FunctionExpense{}
	var order []string
	add := func(nature string, months int, cost, expense, total float64) {
		key := nature + "/" + strconv.Itoa(months)
		e := totals[key]
		if e == nil {
			e = &FunctionExpense{Nature: nature, Months: months}
			totals[key] = e
			order = append(order, key)
		}
		e.Cost += cost * unit
		e.Expense += expense * unit
		e.Total += total * unit
	}
	has := func(nature string, months int) bool {
		return totals[nature+"/"+strconv.Itoa(months)] != nil
	}
	year := 0 // the year of the first matrix, which is the report's
	for i := 0; i < len(lines); i++ {
		if strings.Contains(lines[i], "依功能別彙總") && !strings.Contains(lines[i], "表") && !strings.Contains(lines[i], "如下") {
			i = parseFunctionTable(lines, i, season, add)
		} else if strings.Contains(lines[i], "功能別") || functionPeriodHeading(lines, i) {
			i = parseFunctionMatrix(lines, i, season, &year, add)
		} else if functionColumnHeading(lines[i]) {
			i = parseFunctionColumns(lines, i, season, has, add)
		}
	}
	out := make([]FunctionExpense, 0, len(order))
	for _, key := range order {
		out = append(out, *totals[key])
	}
	return out, nil
}

// functionLines splits the text into trimmed lines, closes the spaces that
// pdftotext leaves between Chinese characters, and joins a label or heading
// that wraps onto the next line.
func functionLines(text string) []string {
	var lines []string
	for _, line := range strings.Split(strings.ReplaceAll(text, "\f", "\n"), "\n") {
		line = strings.TrimSpace(strings.ReplaceAll(line, "　", ""))
		for {
			next := functionHan.ReplaceAllString(line, "$1$2")
			if next == line {
				break
			}
			line = next
		}
		if line != "" {
			lines = append(lines, line)
		}
	}
	for i := 0; i+1 < len(lines); i++ {
		cur, next := lines[i], lines[i+1]
		if strings.ContainsAny(cur, "0123456789") {
			continue
		}
		joined := cur + next
		_, isFunction := functionKind(cur)
		wrapped := functionHanStart(next) && strings.Contains(joined, "依功能別彙總") && !strings.Contains(cur, "依功能別彙總") ||
			// A label that wraps: 其他員工福 / 利費用.
			functionHanStart(cur) && functionHanStart(next) && functionNature(cur) == "" && !isFunction && functionNature(functionLabel(joined)) != "" ||
			// A label whose amounts, or their dollar sign, come on the next line.
			!strings.Contains(cur, "功能別") && (functionNature(cur) != "" || isFunction || strings.TrimRight(cur, "$＄ ") == "") && functionAmountsOnly(next)
		if wrapped {
			lines[i] = joined
			lines = append(lines[:i+1], lines[i+2:]...)
			i--
		}
	}
	return lines
}

var functionAmounts = regexp.MustCompile(`^[$＄\s\d,()（）\-－—]*$`)

// functionAmountsOnly tells a line of amounts, or a lone dollar sign, from text.
func functionAmountsOnly(line string) bool {
	return functionAmounts.MatchString(line) && (strings.ContainsAny(line, "0123456789") || strings.TrimSpace(line) == "$")
}

func functionHanStart(line string) bool {
	for _, r := range line {
		return r >= 0x4e00 && r <= 0x9fff
	}
	return false
}

// functionLabel is the text before a row's amounts.
func functionLabel(line string) string {
	if m := functionRowLabel.FindStringSubmatch(line); m != nil {
		return strings.TrimSpace(m[1])
	}
	return line
}

// functionRow splits a row into its label and amounts; a dash is zero.
func functionRow(line string) (string, []float64, bool) {
	m := functionRowLabel.FindStringSubmatch(line)
	if m == nil {
		return "", nil, false
	}
	var amounts []float64
	for _, token := range functionNumber.FindAllString(m[2], -1) {
		switch {
		case strings.Trim(token, "-－—") == "":
			amounts = append(amounts, 0)
		case strings.HasPrefix(token, "("):
			v, err := strconv.ParseFloat(strings.Trim(strings.ReplaceAll(strings.ReplaceAll(token, ",", ""), " ", ""), "()"), 64)
			if err != nil {
				return "", nil, false
			}
			amounts = append(amounts, -v)
		default:
			v, err := strconv.ParseFloat(strings.ReplaceAll(token, ",", ""), 64)
			if err != nil {
				return "", nil, false
			}
			amounts = append(amounts, v)
		}
	}
	return strings.TrimSpace(m[1]), amounts, len(amounts) > 0
}

// functionNature names a row of a matrix note or the heading of a per-nature
// table. Employee benefits by kind are summed into their total.
func functionNature(label string) string {
	label = strings.TrimPrefix(strings.TrimSpace(label), "減：")
	switch {
	case label == "":
		return ""
	case strings.Contains(label, "折舊") && strings.Contains(label, "攤銷"):
		return ""
	case strings.Contains(label, "折舊"):
		return FunctionDepreciation
	case strings.Contains(label, "攤銷"):
		return FunctionAmortization
	case strings.Contains(label, "折耗"):
		return FunctionDepletion
	case strings.HasPrefix(label, "員工福利費用"), strings.HasPrefix(label, "員工福利"):
		return FunctionEmployeeBenefit
	case strings.Contains(label, "薪資"), strings.Contains(label, "勞健保"), strings.Contains(label, "退休金"),
		strings.Contains(label, "董事酬金"), strings.Contains(label, "其他員工福利"), strings.Contains(label, "股份基礎給付"):
		return FunctionEmployeeBenefit + ":kind"
	}
	return ""
}

// functionKind tells whether a row of a per-nature table is charged to
// operating costs or operating expenses; other functions (non-operating, for
// example) only count in the total.
func functionKind(label string) (string, bool) {
	label = strings.TrimSpace(label)
	switch {
	case label == "":
		return "", false
	case strings.Contains(label, "營業成本") || strings.Contains(label, "銷貨成本") || strings.Contains(label, "成本者"):
		return "cost", true
	case strings.Contains(label, "營業費用") || strings.Contains(label, "費用者") || strings.Contains(label, "推銷") ||
		strings.Contains(label, "管理") || strings.Contains(label, "研究發展") || strings.Contains(label, "研發"):
		return "expense", true
	case strings.Contains(label, "營業外") || label == "其他" || strings.Contains(label, "其他費用") || strings.Contains(label, "其他損失"):
		return "other", true
	}
	return "", false
}

// functionMonths reads a period label: the year, a quarter, the year to date
// or a range of dates.
func functionMonths(label string) int {
	m := functionPeriod.FindStringSubmatch(label)
	if m == nil {
		return 0
	}
	digit := func(s string) int {
		if n := strings.Index("一二三四", s); n >= 0 {
			return n/len("一") + 1
		}
		n, _ := strconv.Atoi(s)
		return n
	}
	switch {
	case m[1] == "度":
		return 12
	case m[2] != "":
		return 3
	case m[3] != "":
		return 3 * digit(m[3])
	case m[1] == "上半年度":
		return 6
	case m[4] != "":
		from, _ := strconv.Atoi(m[4])
		to, _ := strconv.Atoi(m[5])
		return to - from + 1
	}
	return 0
}

// parseFunctionMatrix reads one period of a matrix note from the line that
// names its functions or the period: period labels, then a row per nature with
// the cost, expense and total of the current period, possibly followed by the
// prior period's. A matrix whose headings add a non-operating column has four
// amounts a period; one that splits costs and expenses into continuing and
// discontinued operations has five, and keeps the continuing ones. A matrix of
// a year before the report's is read but not kept.
func parseFunctionMatrix(lines []string, start, season int, year *int, add func(string, int, float64, float64, float64)) int {
	months, labelYear := 0, 0
	i := start
	var heading strings.Builder
	labelAt := -1
	for ; i < len(lines) && i < start+24; i++ {
		if months == 0 {
			months, labelYear, labelAt = functionMonths(lines[i]), functionYear(lines[i]), i
		} else if i != labelAt && functionPeriodHeading(lines, i) {
			// The next period's matrix starts before any row of this one.
			return start
		}
		if label, amounts, ok := functionRow(lines[i]); ok && functionNature(label) != "" && len(amounts) >= 3 {
			break
		}
		heading.WriteString(strings.ReplaceAll(lines[i], " ", ""))
	}
	if i >= len(lines) || i >= start+24 {
		return start
	}
	width := 3
	switch {
	case strings.Contains(heading.String(), "停業單位"):
		width = 5
	case strings.Contains(heading.String(), "營業外"):
		width = 4
	}
	if months == 0 {
		months = map[int]int{1: 3, 4: 12}[season]
	}
	if months == 0 {
		return start
	}
	if *year != 0 && labelYear != 0 && labelYear < *year {
		add = func(string, int, float64, float64, float64) {}
	}
	kinds := map[string][3]float64{}
	explicit := false
	rows := 0
	for ; i < len(lines); i++ {
		label, amounts, ok := functionRow(lines[i])
		if !ok {
			if functionPeriodHeading(lines, i) {
				break
			}
			if functionNature(lines[i]) != "" || functionPageNoise.MatchString(lines[i]) && !strings.Contains(lines[i], "功能別") {
				continue
			}
			break
		}
		nature := functionNature(label)
		if nature == "" || len(amounts) < width || len(amounts)%width != 0 {
			break
		}
		if !functionAdds(amounts[width-1], amounts[:width-1]...) {
			continue
		}
		cost, expense, total := amounts[0], amounts[1], amounts[width-1]
		if width == 5 {
			expense = amounts[2]
		}
		rows++
		switch nature {
		case FunctionEmployeeBenefit + ":kind":
			sum := kinds[FunctionEmployeeBenefit]
			kinds[FunctionEmployeeBenefit] = [3]float64{sum[0] + cost, sum[1] + expense, sum[2] + total}
		case FunctionEmployeeBenefit:
			explicit = true
			add(nature, months, cost, expense, total)
		default:
			add(nature, months, cost, expense, total)
		}
	}
	if sum, ok := kinds[FunctionEmployeeBenefit]; ok && !explicit {
		add(FunctionEmployeeBenefit, months, sum[0], sum[1], sum[2])
	}
	if rows == 0 {
		return start
	}
	if *year == 0 {
		*year = labelYear
	}
	return i - 1
}

// functionPeriodHeading tells a period label followed by a heading of the
// functions without amounts, which starts the next matrix of a note that
// names its functions only once.
func functionPeriodHeading(lines []string, i int) bool {
	return i+1 < len(lines) && functionMonths(lines[i]) != 0 && strings.Contains(strings.ReplaceAll(lines[i+1], " ", ""), "成本者") &&
		!strings.ContainsAny(lines[i+1], "0123456789") && !functionColumnHeading(lines[i+1])
}

// functionYear is the year of a period label, 0 without one.
func functionYear(label string) int {
	m := functionPeriod.FindString(label)
	if m == "" {
		return 0
	}
	year, _ := strconv.Atoi(strings.TrimSpace(m[:strings.Index(m, "年")]))
	return year
}

// parseFunctionTable reads a per-nature table from its heading: rows of
// functions with one amount per period column, then the total row. Two
// columns are this and last year's period; four are the quarter and the year
// to date of each year.
func parseFunctionTable(lines []string, start, season int, add func(string, int, float64, float64, float64)) int {
	heading := lines[start][:strings.Index(lines[start], "依功能別彙總")]
	nature := functionNature(heading)
	if nature == "" || strings.HasSuffix(nature, ":kind") {
		nature = ""
		for j := start - 1; j >= 0 && j >= start-25; j-- {
			if n := functionNature(functionLabel(lines[j])); n != "" {
				nature = strings.TrimSuffix(n, ":kind")
				break
			}
		}
	}
	if nature == "" {
		return start
	}
	var sums [3][]float64 // cost, expense, other
	width := 0
	i := start + 1
	for ; i < len(lines); i++ {
		label, amounts, ok := functionRow(lines[i])
		if !ok {
			if functionPageNoise.MatchString(lines[i]) {
				continue
			}
			return start
		}
		if width == 0 {
			width = len(amounts)
		}
		if len(amounts) != width {
			return start
		}
		kind, isFunction := functionKind(label)
		if label == "" || label == "合計" || label == "總計" {
			break
		}
		if !isFunction {
			return start
		}
		slot := map[string]int{"cost": 0, "expense": 1, "other": 2}[kind]
		if sums[slot] == nil {
			sums[slot] = make([]float64, width)
		}
		for c, v := range amounts {
			sums[slot][c] += v
		}
	}
	if i >= len(lines) {
		return start
	}
	_, total, _ := functionRow(lines[i])
	columns := map[int]int{}
	switch {
	case width == 4 && (season == 2 || season == 3):
		columns = map[int]int{0: 3, 2: season * 3}
	case width == 2 && season == 1:
		columns = map[int]int{0: 3}
	case width == 2 && season == 4:
		columns = map[int]int{0: 12}
	case width == 2:
		// One period of a half-year or nine-month report: read it from the
		// period labels above the heading.
		for j := start - 1; j >= 0 && j >= start-8; j-- {
			if m := functionMonths(lines[j]); m != 0 {
				columns = map[int]int{0: m}
			}
		}
	}
	if len(columns) == 0 {
		return start
	}
	at := func(slot, c int) float64 {
		if sums[slot] == nil {
			return 0
		}
		return sums[slot][c]
	}
	for c := range columns {
		cost, expense, other := at(0, c), at(1, c), at(2, c)
		if !functionAdds(total[c], cost, expense, other) {
			return start
		}
	}
	for _, c := range []int{0, 2} {
		if months, ok := columns[c]; ok {
			add(nature, months, at(0, c), at(1, c), total[c])
		}
	}
	return i
}

// functionColumnHeading tells the heading of a table whose columns are the
// functions: 屬於營業成本者 屬於營業費用者 合計, with or without a non-operating
// column.
func functionColumnHeading(line string) bool {
	s := strings.ReplaceAll(line, " ", "")
	return strings.Contains(s, "成本者") && strings.Contains(s, "費用者") && (strings.HasSuffix(s, "合計") || strings.HasSuffix(s, "總計"))
}

// parseFunctionColumns reads a run of small tables, one a period, whose
// columns are the functions and whose rows are natures (the auditor of Uni-
// President, for example). pdftotext puts their period labels after the
// tables, so the periods come from the order every report uses: this year's
// quarter, last year's, then the year to date of each; a first or fourth
// quarter report has two tables. A run's tables list the same natures: a later
// run of employee benefits by kind counts only for a period without their
// total. Amounts may wrap onto the next lines after a dollar sign.
func parseFunctionColumns(lines []string, start, season int, has func(string, int) bool, add func(string, int, float64, float64, float64)) int {
	type table struct {
		at      int
		rows    map[string][3]float64
		natures string
	}
	var run []table
	i := start
	for i < len(lines) && functionColumnHeading(lines[i]) {
		width := 3
		if strings.Contains(lines[i], "營業外") {
			width = 4
		}
		rows := map[string][3]float64{}
		prefix, label := "", ""
		var amounts []float64
		valid := true
		j := i + 1
		for ; j < len(lines) && valid; j++ {
			line := lines[j]
			if functionColumnHeading(line) {
				break
			}
			if strings.TrimSpace(line) == "$" || strings.TrimSpace(line) == "＄" || functionPageNoise.MatchString(line) {
				continue
			}
			text, values, ok := functionRow(line)
			switch {
			case ok && text == "" && label != "":
				amounts = append(amounts, values...)
			case ok && text != "" && label == "":
				label, amounts = text, values
				if functionNature(prefix+text) != "" {
					label = prefix + text
				}
				prefix = ""
			case ok && label == "":
				// The table's total, without a label.
				label, amounts = "合計", values
			case !ok && !strings.ContainsAny(line, "0123456789") && label == "" && len([]rune(line)) <= 20:
				// A label that wraps (不動產、廠房及設備 / 折舊費用) or a heading
				// between tables.
				prefix = line
				continue
			default:
				valid = false
				continue
			}
			if len(amounts) > width {
				valid = false
			} else if len(amounts) == width {
				nature := functionNature(label)
				if nature != "" && functionAdds(amounts[width-1], amounts[:width-1]...) {
					sum := rows[nature]
					rows[nature] = [3]float64{sum[0] + amounts[0], sum[1] + amounts[1], sum[2] + amounts[width-1]}
				}
				label, amounts = "", nil
			}
		}
		if !valid || label != "" || len(rows) == 0 {
			break
		}
		names := make([]string, 0, len(rows))
		for nature := range rows {
			names = append(names, nature)
		}
		sort.Strings(names)
		run = append(run, table{i, rows, strings.Join(names, ",")})
		i = j
	}
	if len(run) == 0 {
		return start
	}
	// The run ends where the natures change; reading goes on at the next
	// table, or where it stopped.
	n := 1
	for n < len(run) && run[n].natures == run[0].natures {
		n++
	}
	next := i
	if n < len(run) {
		next = run[n].at
	}
	var months []int
	switch {
	case n == 2 && season == 1:
		months = []int{3, 0}
	case n == 2 && season == 4:
		months = []int{12, 0}
	case n == 4 && (season == 2 || season == 3):
		months = []int{3, 0, 3 * season, 0}
	default:
		return start
	}
	for k, m := range months {
		if m == 0 {
			continue
		}
		rows := run[k].rows
		for _, nature := range strings.Split(run[k].natures, ",") {
			v := rows[nature]
			if nature == FunctionEmployeeBenefit+":kind" {
				if _, explicit := rows[FunctionEmployeeBenefit]; explicit || has(FunctionEmployeeBenefit, m) {
					continue
				}
				nature = FunctionEmployeeBenefit
			}
			add(nature, m, v[0], v[1], v[2])
		}
	}
	return next - 1
}

// functionAdds checks that the parts add up to the total, allowing one
// thousand of rounding per part.
func functionAdds(total float64, parts ...float64) bool {
	sum := 0.0
	for _, p := range parts {
		sum += p
	}
	diff := sum - total
	return diff <= float64(len(parts)) && diff >= -float64(len(parts))
}

// functionUnit is the amounts' unit: thousands of TWD unless the report says
// its amounts are in dollars.
func functionUnit(text string) float64 {
	compact := strings.Join(strings.Fields(text), "")
	if strings.Contains(compact, "仟元") || strings.Contains(compact, "千元") {
		return 1000
	}
	if strings.Contains(compact, "新台幣元") || strings.Contains(compact, "新臺幣元") {
		return 1
	}
	return 1000
}

// FinancialReportSource is the TWSE document server's listing of a company's
// electronic financial reports for a year.
func FinancialReportSource(symbol string, year int) string {
	return fmt.Sprintf("https://doc.twse.com.tw/server-java/t57sb01?step=1&colorchg=1&co_id=%s&year=%d&mtype=A", symbol, year-1911)
}

var financialReportLink = regexp.MustCompile(`href='(/pdf/[^']+\.pdf)'`)

// FinancialReportPDF downloads a company's IFRS financial report for a
// quarter from the TWSE document server: the consolidated report, or the
// individual report of a company without subsidiaries. It returns no file when
// neither has been filed, and the name of the file it read.
func (o *Official) FinancialReportPDF(ctx context.Context, symbol string, year, season int) ([]byte, string, error) {
	for _, kind := range []string{"AI1", "AI2"} {
		name := fmt.Sprintf("%d%02d_%s_%s.pdf", year, season, symbol, kind)
		form := url.Values{"colorchg": {"1"}, "step": {"9"}, "kind": {"A"}, "co_id": {symbol}, "filename": {name}}
		page, err := o.document(ctx, "POST", "https://doc.twse.com.tw/server-java/t57sb01", form.Encode(), 0)
		if err != nil {
			return nil, "", err
		}
		decoded, err := traditionalchinese.Big5.NewDecoder().Bytes(page)
		if err != nil {
			return nil, "", err
		}
		if strings.Contains(string(decoded), "檔案不存在") {
			continue
		}
		link := financialReportLink.FindSubmatch(decoded)
		if link == nil {
			return nil, "", fmt.Errorf("電子資料查詢作業沒有提供 %s 的下載連結", name)
		}
		pdf, err := o.document(ctx, "GET", "https://doc.twse.com.tw"+string(link[1]), "", DocumentPause)
		if err != nil {
			return nil, "", err
		}
		if !strings.HasPrefix(string(pdf), "%PDF") {
			return nil, "", fmt.Errorf("%s 不是 PDF 檔", name)
		}
		return pdf, name, nil
	}
	return nil, "", nil
}

// DocumentPause is the wait after each report downloaded from the TWSE
// document server (a request for its link waits the usual two seconds), and
// DocumentCooldown the wait after the server answers that too much was
// downloaded (下載過量，請稍候!), which it sends without HTTP headers.
var (
	DocumentPause    = 20 * time.Second
	DocumentCooldown = 10 * time.Minute
)

// document makes one request to the TWSE document server within its own
// request budget, which then waits at least pause.
func (o *Official) document(ctx context.Context, method, address, form string, pause time.Duration) ([]byte, error) {
	cooldown := pause
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	var body io.Reader
	if form != "" {
		body = strings.NewReader(form)
	}
	req, _ := http.NewRequestWithContext(ctx, method, address, body)
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	if form != "" {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	client := *o.HTTP
	client.Timeout = 3 * time.Minute
	res, e := client.Do(req)
	if e != nil && strings.Contains(e.Error(), "malformed HTTP response") {
		cooldown = DocumentCooldown
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if e != nil {
		return nil, fmt.Errorf("證交所電子資料查詢作業連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = max(DocumentPause, store.SourceRetryAfter(res.Header.Get("Retry-After")))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("證交所電子資料查詢作業 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 64<<20))
}

// ErrNoPDFText reports that the server lacks poppler's pdftotext.
var ErrNoPDFText = errors.New("伺服器未安裝 pdftotext（poppler-utils），無法讀取財報 PDF")

// ReportText converts a report PDF to text in content order with poppler's
// pdftotext, which also opens the reports encrypted without a user password.
func ReportText(ctx context.Context, pdf []byte) (string, error) {
	tool, err := exec.LookPath("pdftotext")
	if err != nil {
		return "", ErrNoPDFText
	}
	file, err := os.CreateTemp("", "report-*.pdf")
	if err != nil {
		return "", err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(pdf); err == nil {
		err = file.Close()
	}
	if err != nil {
		file.Close()
		return "", err
	}
	out, err := exec.CommandContext(ctx, tool, "-raw", "-enc", "UTF-8", "-q", file.Name(), "-").Output()
	if err != nil {
		return "", fmt.Errorf("pdftotext：%w", err)
	}
	return string(out), nil
}
