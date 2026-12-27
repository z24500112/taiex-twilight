package httpapi

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
)

// The answers of the tools are the pages' own, with less around them: rows of
// the same shape become one table, whose names are said once.

// aiTable is rows under their names.
type aiTable struct {
	Columns []string `json:"欄位"`
	Rows    [][]any  `json:"資料"`
	Note    string   `json:"備註,omitempty"`
}

// aiFirst are the columns that say what a row is, in the order they are read;
// the others follow by name.
var aiFirst = []string{"編號", "任務編號", "群組編號", "月份", "季末", "年", "日期", "時間", "起", "迄", "代號", "名稱", "市場", "產業", "券商", "類別", "買賣", "開", "高", "低", "收", "收盤", "收盤價", "成交價", "漲跌", "漲跌%", "成交張", "成交億元"}

func aiPlace(name string) int {
	if i := slices.Index(aiFirst, name); i >= 0 {
		return i
	}
	return len(aiFirst)
}

// aiKept is a part an AI has to be able to send back as it is, a condition
// for one: never made a table nor cut.
type aiKept struct{ v any }

func (k aiKept) MarshalJSON() ([]byte, error) { return []byte(aiCompactJSON(k.v)), nil }

// aiTables turns every list of like objects into a table.
func aiTables(v any) any {
	switch v := v.(type) {
	case map[string]any:
		for k := range v {
			v[k] = aiTables(v[k])
		}
	case []any:
		for i := range v {
			v[i] = aiTables(v[i])
		}
		if t := aiAsTable(v); t != nil {
			return t
		}
	}
	return v
}

func aiAsTable(rows []any) *aiTable {
	if len(rows) < 2 {
		return nil
	}
	seen, first := map[string]int{}, []string{}
	for _, row := range rows {
		m, ok := row.(map[string]any)
		if !ok {
			return nil
		}
		names := make([]string, 0, len(m))
		for k := range m {
			names = append(names, k)
		}
		sort.Slice(names, func(i, j int) bool {
			if a, b := aiPlace(names[i]), aiPlace(names[j]); a != b {
				return a < b
			}
			return names[i] < names[j]
		})
		for _, k := range names {
			if seen[k] == 0 {
				first = append(first, k)
			}
			seen[k]++
		}
	}
	filled := 0
	for _, n := range seen {
		filled += n
	}
	// Objects that have little in common stay as they are.
	if filled*2 < len(first)*len(rows) {
		return nil
	}
	t := &aiTable{}
	for _, name := range first {
		// A column nobody has a value in says nothing.
		if slices.ContainsFunc(rows, func(row any) bool { return row.(map[string]any)[name] != nil }) {
			t.Columns = append(t.Columns, name)
		}
	}
	for _, row := range rows {
		m, line := row.(map[string]any), make([]any, len(t.Columns))
		for i, name := range t.Columns {
			line[i] = m[name]
		}
		t.Rows = append(t.Rows, line)
	}
	return t
}

// aiShorten cuts the longest list or text of an answer to about a share of
// its length, and says so. False when there is nothing left to cut.
func aiShorten(v *any, share float64) bool {
	best, cut := 0, func() {}
	var walk func(any, func(any))
	weigh := func(x any, do func()) {
		if n := len(aiCompactJSON(x)); n > best {
			best, cut = n, do
		}
	}
	keep := func(n int) int { return max(1, min(n-1, int(float64(n)*share*0.95))) }
	walk = func(x any, put func(any)) {
		switch x := x.(type) {
		case *aiTable:
			if n := len(x.Rows); n > 1 {
				weigh(x, func() {
					x.Rows = x.Rows[:keep(n)]
					x.Note = fmt.Sprintf("內容太長，只列前 %d 筆；請縮小範圍或翻頁再查", len(x.Rows))
				})
			}
		case []any:
			for i := range x {
				walk(x[i], func(v any) { x[i] = v })
			}
			if n := len(x); n > 1 {
				weigh(x, func() { put(append(slices.Clone(x[:keep(n)]), "……（內容太長，後面省略）")) })
			}
		case map[string]any:
			for k := range x {
				walk(x[k], func(v any) { x[k] = v })
			}
		case string:
			if r := []rune(x); len(r) > 400 {
				weigh(x, func() { put(string(r[:keep(len(r))]) + "……（內容太長，後面省略）") })
			}
		}
	}
	walk(*v, func(x any) { *v = x })
	if best == 0 {
		return false
	}
	cut()
	return true
}

// aiPick takes the named fields of an object, under other names if a pair
// says so: "close=收盤價".
func aiPick(m map[string]any, fields ...string) map[string]any {
	out := map[string]any{}
	for _, f := range fields {
		from, to := f, f
		if i := slices.Index([]byte(f), '='); i >= 0 {
			from, to = f[:i], f[i+1:]
		}
		if v, ok := m[from]; ok && v != nil && v != "" {
			out[to] = v
		}
	}
	return out
}

func aiPickRows(v any, fields ...string) []any {
	rows, _ := v.([]any)
	out := make([]any, 0, len(rows))
	for _, row := range rows {
		if m, ok := row.(map[string]any); ok {
			out = append(out, aiPick(m, fields...))
		}
	}
	return out
}

// aiWithout leaves the named fields of an object out.
func aiWithout(m map[string]any, fields ...string) map[string]any {
	for _, f := range fields {
		delete(m, f)
	}
	return m
}

func aiFloat(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		f, ok := v.(float64)
		return f, ok
	}
	f, err := n.Float64()
	return f, err == nil
}
