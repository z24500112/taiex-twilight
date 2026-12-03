package importer

import (
	"bytes"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"fmt"
	"github.com/xuri/excelize/v2"
	"io"
	"math"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type Record struct {
	Symbol      string             `json:"symbol"`
	Name        string             `json:"name"`
	Date        string             `json:"date"`
	Values      map[string]float64 `json:"values"`
	Quarantined bool               `json:"quarantined"`
}
type Warning struct {
	Severity string `json:"severity"`
	Message  string `json:"message"`
	Date     string `json:"date,omitempty"`
	Sheet    string `json:"sheet,omitempty"`
}
type Preview struct {
	Records  []Record       `json:"records"`
	Warnings []Warning      `json:"warnings"`
	Sheets   map[string]any `json:"sheets"`
	Hash     string         `json:"hash"`
}

var Headers = []string{"date", "symbol", "name", "e_pct", "f_pct", "g_pct", "d_pct", "m1_pct", "m5_pct", "m10_pct", "m20_pct", "trust_ratio_pct", "trust_days", "broker_days"}

func Template() string { return strings.Join(Headers, ",") + "\n" }
func Parse(filename string, data []byte) (Preview, error) {
	p := Preview{Records: []Record{}, Warnings: []Warning{}, Sheets: map[string]any{}}
	sum := sha256.Sum256(data)
	p.Hash = hex.EncodeToString(sum[:])
	ext := strings.ToLower(filepath.Ext(filename))
	if ext == ".csv" {
		return parseCSV(data, p)
	}
	if ext != ".xlsx" {
		return p, fmt.Errorf("只支援 .xlsx 與 UTF-8 CSV")
	}
	f, e := excelize.OpenReader(bytes.NewReader(data), excelize.Options{UnzipSizeLimit: 128 << 20, UnzipXMLSizeLimit: 32 << 20})
	if e != nil {
		return p, fmt.Errorf("無法讀取 Excel：%w", e)
	}
	defer f.Close()
	tables := map[string][][]string{}
	for _, name := range []string{"貼股籌", "1貼投本%", "2貼投量%", "3貼主本%"} {
		exists := false
		for _, s := range f.GetSheetList() {
			if s == name {
				exists = true
			}
		}
		if !exists {
			p.Warnings = append(p.Warnings, Warning{Severity: "warning", Message: "找不到輸入表，相關欄位會保持缺漏", Sheet: name})
			continue
		}
		rows, e := f.GetRows(name, excelize.Options{RawCellValue: true})
		if e != nil {
			return p, e
		}
		if len(rows) > 100001 {
			return p, fmt.Errorf("單張輸入表超過 100,000 列")
		}
		tables[name] = rows
	}
	if len(tables) == 0 {
		return p, fmt.Errorf("沒有找到四張 SOP 原始輸入表")
	}
	records := map[string]*Record{}
	originals := map[string]map[string]map[string]string{}
	for _, name := range []string{"貼股籌", "1貼投本%", "2貼投量%", "3貼主本%"} {
		rows := tables[name]
		if len(rows) < 2 {
			continue
		}
		dates := map[string]int{}
		seen := map[string]string{}
		originals[name] = map[string]map[string]string{}
		for idx, cells := range rows[1:] {
			get := func(i int) string {
				if i < len(cells) {
					return strings.TrimSpace(cells[i])
				}
				return ""
			}
			if get(0) == "" {
				continue
			}
			date, e := parseDate(get(0))
			if e != nil {
				p.Warnings = append(p.Warnings, Warning{Severity: "error", Sheet: name, Message: fmt.Sprintf("第 %d 列日期格式不正確，已略過", idx+2)})
				continue
			}
			symbol, stockName := get(2), get(3)
			if symbol == "" {
				continue
			}
			key := date + "|" + symbol
			signature := strings.Join(cells, "\x1f")
			if old, ok := seen[key]; ok {
				severity := "warning"
				if old != signature {
					severity = "error"
				}
				p.Warnings = append(p.Warnings, Warning{Severity: severity, Sheet: name, Date: date, Message: fmt.Sprintf("%s 重複日期與代號，已隔離", symbol)})
				if r := records[key]; r != nil {
					r.Quarantined = true
				}
				continue
			}
			seen[key] = signature
			dates[date]++
			if originals[name][date] == nil {
				originals[name][date] = map[string]string{}
			}
			first := make([]string, 10)
			for i := range first {
				first[i] = get(i)
			}
			originals[name][date][symbol] = strings.Join(first, "\x1f")
			r := records[key]
			if r == nil {
				r = &Record{Symbol: symbol, Name: stockName, Date: date, Values: map[string]float64{}}
				records[key] = r
			}
			put := func(column int, field string, scale float64) {
				text := get(column)
				if text == "" || text == "--" {
					return
				}
				v, err := number(text)
				if err != nil {
					r.Quarantined = true
					p.Warnings = append(p.Warnings, Warning{Severity: "error", Sheet: name, Date: date, Message: fmt.Sprintf("%s 的 %s 不是有效數字", symbol, field)})
					return
				}
				r.Values[field] = v * scale
			}
			switch name {
			case "貼股籌":
				put(6, "close", 1)
				put(28, "m1", .01)
				put(29, "m5", .01)
				put(30, "m10", .01)
				put(31, "m20", .01)
				put(33, "trust_ratio", .01)
				put(27, "trust_days", 1)
				put(25, "broker_days", 1)
			case "1貼投本%":
				put(5, "d", .01)
				put(9, "e", .01)
			case "2貼投量%":
				put(4, "f", 1)
			case "3貼主本%":
				put(5, "g", .01)
			}
		}
		dateList := []string{}
		for d := range dates {
			dateList = append(dateList, d)
		}
		sort.Strings(dateList)
		p.Sheets[name] = map[string]any{"rows": len(seen), "dates": dateList, "day_count": len(dateList)}
	}
	a, b := originals["1貼投本%"], originals["3貼主本%"]
	for date, rows := range a {
		other := b[date]
		if len(rows) < 2 || len(rows) != len(other) {
			continue
		}
		same := true
		for code, value := range rows {
			if other[code] != value {
				same = false
				break
			}
		}
		if same {
			p.Warnings = append(p.Warnings, Warning{Severity: "error", Date: date, Message: fmt.Sprintf("投本與主本 %d 筆完全相同，疑似誤貼；該日資料已隔離", len(rows))})
			for key, r := range records {
				if strings.HasPrefix(key, date+"|") {
					r.Quarantined = true
				}
			}
		}
	}
	sets := []string{}
	for _, name := range []string{"1貼投本%", "2貼投量%", "3貼主本%"} {
		if info, ok := p.Sheets[name].(map[string]any); ok {
			sets = append(sets, strings.Join(info["dates"].([]string), ","))
		}
	}
	if len(sets) > 1 {
		for _, s := range sets[1:] {
			if s != sets[0] {
				p.Warnings = append(p.Warnings, Warning{Severity: "warning", Message: "投本、投量、主本的日期集合不同，缺少日期不會以零補入"})
				break
			}
		}
	}
	for _, r := range records {
		p.Records = append(p.Records, *r)
	}
	sort.Slice(p.Records, func(i, j int) bool {
		a, b := p.Records[i], p.Records[j]
		if a.Date == b.Date {
			return a.Symbol < b.Symbol
		}
		return a.Date < b.Date
	})
	return p, nil
}
func parseCSV(data []byte, p Preview) (Preview, error) {
	data = bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	reader := csv.NewReader(bytes.NewReader(data))
	header, e := reader.Read()
	if e != nil {
		return p, e
	}
	cols := map[string]int{}
	for i, h := range header {
		cols[strings.TrimSpace(h)] = i
	}
	for _, name := range []string{"date", "symbol", "name"} {
		if _, ok := cols[name]; !ok {
			return p, fmt.Errorf("CSV 缺少 %s 欄，請下載模板", name)
		}
	}
	seen := map[string]bool{}
	for line := 2; ; line++ {
		row, e := reader.Read()
		if e == io.EOF {
			break
		}
		if e != nil {
			return p, fmt.Errorf("CSV 第 %d 列：%w", line, e)
		}
		if line > 100001 {
			return p, fmt.Errorf("CSV 超過 100,000 列")
		}
		get := func(name string) string {
			if i, ok := cols[name]; ok && i < len(row) {
				return strings.TrimSpace(row[i])
			}
			return ""
		}
		date, e := parseDate(get("date"))
		if e != nil {
			return p, fmt.Errorf("CSV 第 %d 列日期不正確", line)
		}
		r := Record{Date: date, Symbol: get("symbol"), Name: get("name"), Values: map[string]float64{}}
		if r.Symbol == "" {
			return p, fmt.Errorf("CSV 第 %d 列缺少代號", line)
		}
		key := date + "|" + r.Symbol
		if seen[key] {
			return p, fmt.Errorf("CSV 有重複的日期與代號：%s", key)
		}
		seen[key] = true
		for _, field := range Headers[3:] {
			value := get(field)
			if value == "" {
				continue
			}
			n, e := number(value)
			if e != nil {
				return p, fmt.Errorf("CSV 第 %d 列 %s 格式錯誤", line, field)
			}
			target := strings.TrimSuffix(field, "_pct")
			if strings.HasSuffix(field, "_pct") {
				n /= 100
			}
			r.Values[target] = n
		}
		p.Records = append(p.Records, r)
	}
	p.Sheets["CSV"] = map[string]any{"rows": len(p.Records), "unit": "所有 _pct 欄位以百分點填寫，例如 10 表示 10%"}
	return p, nil
}
func number(s string) (float64, error) {
	s = strings.ReplaceAll(strings.TrimSpace(s), ",", "")
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, fmt.Errorf("不是有限數字")
	}
	return v, nil
}
func parseDate(s string) (string, error) {
	for _, layout := range []string{"2006-01-02", "2006/01/02", "2006/1/2", "1/2/2006"} {
		if t, e := time.Parse(layout, s); e == nil {
			return t.Format("2006-01-02"), nil
		}
	}
	if n, e := strconv.ParseFloat(s, 64); e == nil && n > 20000 && n < 100000 {
		t, e := excelize.ExcelDateToTime(n, false)
		if e == nil {
			return t.Format("2006-01-02"), nil
		}
	}
	return "", fmt.Errorf("日期錯誤")
}
