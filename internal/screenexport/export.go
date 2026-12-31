// Package screenexport writes a 快速選股 run's stocks as Excel, CSV or JSON:
// the download of its result page and the file a 完成 notification brings
// (user, 2026-12-23) are the same.
package screenexport

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"iter"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/xuri/excelize/v2"
	"twstock/internal/research"
)

// Column is one column of an export: the key of its value in a row, its
// heading and, for a condition's value, what the condition reads.
type Column struct {
	Key     string            `json:"key"`
	Label   string            `json:"label"`
	Unit    string            `json:"unit,omitempty"`
	Operand *research.Operand `json:"operand,omitempty"`
	// Of a 腳本文字 condition: its script, and whether the column has every
	// line the script wrote or the phrases found in them.
	script string
	lines  bool
}

// Table is an export as JSON.
type Table struct {
	Columns []Column         `json:"columns"`
	Items   []map[string]any `json:"items"`
}

// Columns are a run's: the stock, its day and price, and a value for each
// thing its conditions compare.
func Columns(d research.ScreenDefinition) []Column {
	cols := []Column{
		{Key: "symbol", Label: "股票代號"}, {Key: "name", Label: "股票名稱"}, {Key: "market", Label: "市場"},
		{Key: "date", Label: "分析日期"}, {Key: "status", Label: "符合狀態"},
		{Key: "close", Label: "收盤價（元）"}, {Key: "change_rate", Label: "漲跌幅（%）", Unit: "小數比例"},
		{Key: "volume_lots", Label: "成交張數（張）"}, {Key: "amount", Label: "成交金額（元）"}, {Key: "paid_capital", Label: "股本（元）"},
	}
	for i, o := range d.ResultOperands() {
		field, _ := research.FieldByID(o.Field)
		label := field.Name
		if label == "" {
			label = o.Field
		}
		if o.Period > 0 {
			label += fmt.Sprintf("（%d 期）", o.Period)
		}
		if o.Lag > 0 {
			label = fmt.Sprintf("前 %d 期 %s", o.Lag, label)
		}
		if o.Aggregate != "" {
			op := map[string]string{"sum": "合計", "mean": "平均", "min": "最低", "max": "最高"}[o.Aggregate]
			label = fmt.Sprintf("最近 %d 根%s %s", o.Window, op, label)
		}
		if field.DisplayUnit != "" {
			label += "（" + field.DisplayUnit + "）"
		}
		cols = append(cols, Column{Key: fmt.Sprintf("condition_%d", i+1), Label: "條件數值 · " + label, Unit: field.Unit, Operand: &o})
	}
	for i, script := range d.TextScripts() {
		name := ""
		if script.Name != "" {
			name = " · " + script.Name
		}
		cols = append(cols, Column{Key: fmt.Sprintf("text_found_%d", i+1), Label: "符合的腳本文字" + name, script: script.Script},
			Column{Key: fmt.Sprintf("text_lines_%d", i+1), Label: "K 線上的腳本文字" + name, script: script.Script, lines: true})
	}
	return append(cols, Column{Key: "missing", Label: "缺漏原因"})
}

// Filter picks a run's stocks: $1 the run, $2 a status or "" for all, $3 a
// date or null for every day.
const Filter = " FROM screening_results WHERE run_id=$1::text::bigint AND ($2='' OR status=$2) AND ($3::date IS NULL OR date=$3)"

// Order is the rows' order by a column of the result page (sort) and its
// direction; without one, the run's own sort, from its larger end when
// descending.
func Order(sort, direction string, descending bool) string {
	column := "sort_value"
	switch sort {
	case "paid_capital":
		column = "(payload->>'paid_capital')::bigint"
	case "symbol":
		column = "symbol"
	case "close", "amount", "volume_lots", "change_rate":
		column = "(payload->>'" + sort + "')::double precision"
	}
	dir := "DESC"
	if direction == "asc" {
		dir = "ASC"
	} else if direction == "" && !descending {
		dir = "ASC"
	}
	return " ORDER BY date ASC," + column + " " + dir + " NULLS LAST,symbol"
}

type querier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// Results opens the stocks of a run with the columns its conditions give
// them. The caller closes the returned rows after reading.
func Results(ctx context.Context, db querier, run, status string, date any, d research.ScreenDefinition, order string) ([]Column, Rows, pgx.Rows, error) {
	columns := Columns(d)
	operandKeys := map[string]string{}
	for _, col := range columns {
		if col.Operand != nil {
			key, _ := json.Marshal(col.Operand)
			operandKeys[string(key)] = col.Key
		}
	}
	// Keep the original evidence in the database. Legacy rows only stored field values.
	rows, err := db.Query(ctx, `SELECT payload - ARRAY['sources','revisions','explanation','values','operands'],
		payload->'operands', CASE WHEN jsonb_typeof(payload->'operands') IS DISTINCT FROM 'array' THEN payload->'values' END`+Filter+order, run, status, date)
	if err != nil {
		return nil, nil, nil, err
	}
	return columns, resultRows(rows, columns, operandKeys), rows, nil
}

// Rows are an export's rows, each by its columns' keys, read as they are
// written.
type Rows = iter.Seq2[map[string]any, error]

func resultRows(rows pgx.Rows, columns []Column, operandKeys map[string]string) Rows {
	return func(yield func(map[string]any, error) bool) {
		for rows.Next() {
			var base, legacy map[string]any
			var operands []struct {
				Operand research.Operand
				Value   any
			}
			if err := rows.Scan(&base, &operands, &legacy); err != nil {
				yield(nil, err)
				return
			}
			item := make(map[string]any, len(columns))
			for _, col := range columns {
				item[col.Key] = base[col.Key]
				if col.Operand != nil && legacy != nil {
					// A single saved bar can reproduce a period-specific value, but cannot reconstruct a lag or window.
					item[col.Key] = research.Value([]research.Bar{{Values: legacy}}, 0, *col.Operand)
				}
			}
			for _, col := range columns {
				if col.script != "" {
					item[col.Key] = scriptLines(base["texts"], col)
				}
			}
			for _, entry := range operands {
				key, _ := json.Marshal(entry.Operand)
				if column, ok := operandKeys[string(key)]; ok {
					item[column] = entry.Value
				}
			}
			if !yield(item, nil) {
				return
			}
		}
		if err := rows.Err(); err != nil {
			yield(nil, err)
		}
	}
}

// scriptLines are what a script wrote on a row's stock, for its column.
func scriptLines(texts any, col Column) any {
	list, _ := texts.([]any)
	for _, entry := range list {
		if text, _ := entry.(map[string]any); text["script"] == col.script {
			if col.lines {
				return text["lines"]
			}
			return text["found"]
		}
	}
	return nil
}

// WriteJSON writes the columns and the rows, ratios as decimals.
func WriteJSON(out io.Writer, columns []Column, items Rows) error {
	if _, err := io.WriteString(out, `{"columns":`); err != nil {
		return err
	}
	enc := json.NewEncoder(out)
	if err := enc.Encode(columns); err != nil {
		return err
	}
	if _, err := io.WriteString(out, `,"items":[`); err != nil {
		return err
	}
	first := true
	for item, err := range items {
		if err != nil {
			return err
		}
		if !first {
			if _, err = io.WriteString(out, ","); err != nil {
				return err
			}
		}
		if err = enc.Encode(item); err != nil {
			return err
		}
		first = false
	}
	_, err := io.WriteString(out, "]}")
	return err
}

func sheetValue(col Column, value any) any {
	switch v := value.(type) {
	case string:
		var label string
		switch col.Key {
		case "market":
			label = map[string]string{"twse": "上市", "tpex": "上櫃", "emerging": "興櫃", "etf": "ETF", "unknown": "市場待確認"}[v]
		case "status":
			label = map[string]string{"matched": "符合", "unmatched": "未符合", "unknown": "未知"}[v]
		}
		if label != "" {
			return label
		}
	case []any:
		parts := make([]string, 0, len(v))
		for _, reason := range v {
			parts = append(parts, fmt.Sprint(reason))
		}
		return strings.Join(parts, "；")
	}
	return value
}

// WriteCSV writes a file Excel opens as it is: UTF-8 marked, ratios as
// percentages, and no cell a formula.
func WriteCSV(out io.Writer, columns []Column, items Rows) error {
	if _, err := io.WriteString(out, "\uFEFF"); err != nil {
		return err
	}
	writer := csv.NewWriter(out)
	writer.UseCRLF = true
	line := make([]string, len(columns))
	for i, col := range columns {
		line[i] = col.Label
	}
	if err := writer.Write(line); err != nil {
		return err
	}
	for item, err := range items {
		if err != nil {
			return err
		}
		for i, col := range columns {
			switch v := sheetValue(col, item[col.Key]).(type) {
			case nil:
				line[i] = ""
			case string:
				line[i] = v
				if strings.IndexAny(strings.TrimLeft(v, " "), "=+-@\t\r\n") == 0 {
					line[i] = "'" + v
				}
			case float64:
				if col.Unit == "小數比例" {
					line[i] = strconv.FormatFloat(v*100, 'g', 15, 64) + "%"
				} else {
					line[i] = strconv.FormatFloat(v, 'f', -1, 64)
				}
			default:
				line[i] = fmt.Sprint(v)
			}
		}
		if err := writer.Write(line); err != nil {
			return err
		}
	}
	writer.Flush()
	return writer.Error()
}

// WriteXLSX writes a run's workbook of one sheet, 選股結果.
func WriteXLSX(out io.Writer, columns []Column, items Rows) error {
	return WriteSheetXLSX(out, "選股結果", columns, items)
}

// WriteSheetXLSX writes the rows as one sheet: a bold header row, 小數比例
// columns as percentages.
func WriteSheetXLSX(out io.Writer, sheet string, columns []Column, items Rows) error {
	return WriteSheetsXLSX(out, columns, Sheet{Name: sheet, Rows: items})
}

// Sheet is one sheet of a workbook: its name, its rows and, when they are not
// the workbook's, its own columns.
type Sheet struct {
	Name    string
	Rows    Rows
	Columns []Column
}

// WriteSheetsXLSX writes one workbook with a sheet for each set of rows, in
// order, with the same columns (the next-day day-trade list: 做多 and 做空 in
// one workbook, user 2026-12-21) or each its own.
func WriteSheetsXLSX(out io.Writer, columns []Column, sheets ...Sheet) error {
	book := excelize.NewFile()
	defer book.Close()
	if err := book.SetSheetName("Sheet1", sheets[0].Name); err != nil {
		return err
	}
	for _, sheet := range sheets[1:] {
		if _, err := book.NewSheet(sheet.Name); err != nil {
			return err
		}
	}
	headerStyle, err := book.NewStyle(&excelize.Style{Font: &excelize.Font{Bold: true}})
	if err != nil {
		return err
	}
	pctStyle, err := book.NewStyle(&excelize.Style{NumFmt: 10})
	if err != nil {
		return err
	}
	for _, sheet := range sheets {
		own := columns
		if sheet.Columns != nil {
			own = sheet.Columns
		}
		if err = writeSheetRows(book, sheet, own, headerStyle, pctStyle); err != nil {
			return err
		}
	}
	return book.Write(out)
}

func writeSheetRows(book *excelize.File, sheet Sheet, columns []Column, headerStyle, pctStyle int) error {
	stream, err := book.NewStreamWriter(sheet.Name)
	if err != nil {
		return err
	}
	cells := make([]any, len(columns))
	for i, col := range columns {
		width := min(70, max(14, utf8.RuneCountInString(col.Label)*2+2))
		if err = stream.SetColWidth(i+1, i+1, float64(width)); err != nil {
			return err
		}
		cells[i] = excelize.Cell{StyleID: headerStyle, Value: col.Label}
	}
	if err = stream.SetRow("A1", cells); err != nil {
		return err
	}
	n := 1
	for item, err := range sheet.Rows {
		if err != nil {
			return err
		}
		n++
		if n > excelize.TotalRows {
			return excelize.ErrMaxRows
		}
		for i, col := range columns {
			v := sheetValue(col, item[col.Key])
			cells[i] = v
			if col.Unit == "小數比例" && v != nil {
				cells[i] = excelize.Cell{StyleID: pctStyle, Value: v}
			}
		}
		if err = stream.SetRow("A"+strconv.Itoa(n), cells); err != nil {
			return err
		}
	}
	return stream.Flush()
}
