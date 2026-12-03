package httpapi

import (
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const watchImportLimit = 1000
const watchImportBytes = 100 * 1024

type watchImportRequest struct {
	GroupIDs   []int64 `json:"group_ids"`
	Text       string  `json:"text"`
	CodeColumn *int    `json:"code_column"`
	NameColumn *int    `json:"name_column"`
	SkipHeader *bool   `json:"skip_header"`
}
type watchCandidate struct {
	Symbol        string `json:"symbol"`
	Name          string `json:"name"`
	Market        string `json:"market"`
	Kind          string `json:"kind"`
	Delisted      bool   `json:"delisted"`
	TradingStatus string `json:"trading_status"`
	Watched       bool   `json:"watched"`
}
type watchPreviewRow struct {
	Line       int              `json:"line"`
	Input      string           `json:"input"`
	Status     string           `json:"status"`
	Match      *watchCandidate  `json:"match,omitempty"`
	Candidates []watchCandidate `json:"candidates"`
}

func watchCell(s string) string {
	return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(norm.NFKC.String(s)), "'"))
}
func watchHeader(s string) string {
	switch strings.ToLower(watchCell(s)) {
	case "代號", "代碼", "股票代號", "股票代碼", "證券代號", "證券代碼", "symbol", "stock_id":
		return "code"
	case "名稱", "股票名稱", "證券名稱", "name", "stock_name":
		return "name"
	}
	return ""
}
func parseWatchPaste(b watchImportRequest) ([][]string, int, int, bool, error) {
	if len(b.Text) > watchImportBytes || !utf8.ValidString(b.Text) {
		return nil, 0, 0, false, errors.New("貼上內容限100KB以內的文字")
	}
	s := strings.TrimSpace(strings.TrimPrefix(b.Text, "\ufeff"))
	if s == "" {
		return nil, 0, 0, false, errors.New("請先貼上股票代碼或名稱")
	}
	delim := ','
	if strings.Contains(s, "\t") {
		delim = '\t'
	} else {
		s = strings.ReplaceAll(s, "，", ",")
	}
	r := csv.NewReader(strings.NewReader(s))
	r.Comma = delim
	r.FieldsPerRecord = -1
	r.TrimLeadingSpace = true
	rows := [][]string{}
	width := 0
	for {
		row, e := r.Read()
		if e == io.EOF {
			break
		}
		if e != nil {
			return nil, 0, 0, false, errors.New("欄位格式不正確，請直接貼上Excel儲存格內容")
		}
		empty := true
		for i := range row {
			row[i] = watchCell(row[i])
			if row[i] != "" {
				empty = false
			}
		}
		// Comma-separated single-column lists are not a code/name pair. Excel
		// code/name pairs retain their tab separator; CSV headers identify tables.
		if delim == ',' && len(row) > 1 && !strings.Contains(s, "\t") && watchHeader(row[0]) == "" && (len(rows) == 0 || len(rows[0]) == 1) {
			for _, v := range row {
				if v != "" {
					rows = append(rows, []string{v})
				}
			}
			width = max(width, 1)
			if len(rows) > watchImportLimit {
				return nil, 0, 0, false, errors.New("每次最多1,000列")
			}
			continue
		}
		if empty {
			continue
		}
		rows = append(rows, row)
		width = max(width, len(row))
		if len(rows) > watchImportLimit+1 {
			return nil, 0, 0, false, errors.New("每次最多1,000列")
		}
	}
	if len(rows) == 0 {
		return nil, 0, 0, false, errors.New("沒有可匯入的內容")
	}
	code, name := -1, -1
	header := false
	for i, v := range rows[0] {
		switch watchHeader(v) {
		case "code":
			code = i
			header = true
		case "name":
			name = i
			header = true
		}
	}
	if !header {
		if width == 1 {
			code = 0
		} else if width == 2 {
			code = 0
			name = 1
		}
	}
	if b.CodeColumn != nil {
		code = *b.CodeColumn
	}
	if b.NameColumn != nil {
		name = *b.NameColumn
	}
	if b.SkipHeader != nil {
		header = *b.SkipHeader
	}
	if code < -1 || name < -1 || code >= width || name >= width || (code >= 0 && code == name) {
		return nil, 0, 0, false, errors.New("請選擇不同且有效的代碼與名稱欄位")
	}
	needs := width > 2 && b.CodeColumn == nil && b.NameColumn == nil
	if header {
		rows = rows[1:]
	}
	if len(rows) > watchImportLimit {
		return nil, 0, 0, false, errors.New("每次最多1,000列")
	}
	if !needs && code < 0 && name < 0 {
		return nil, 0, 0, false, errors.New("請至少選擇代碼或名稱欄")
	}
	return rows, code, name, needs, nil
}
func matchWatchRows(rows [][]string, code, name int, catalog []watchCandidate) []watchPreviewRow {
	out := make([]watchPreviewRow, 0, len(rows))
	seen := map[string]bool{}
	cell := func(row []string, i int) string {
		if i >= 0 && i < len(row) {
			return row[i]
		}
		return ""
	}
	for i, row := range rows {
		a, b := cell(row, code), cell(row, name)
		candidates := []watchCandidate{}
		exact := []watchCandidate{}
		for _, c := range catalog {
			codeOK := a != "" && strings.EqualFold(c.Symbol, a)
			// In a single selected column, a complete name is accepted as well.
			nameOK := b != "" && c.Name == b
			if name < 0 && c.Name == a {
				codeOK = true
			}
			if code < 0 && strings.EqualFold(c.Symbol, b) {
				nameOK = true
			}
			if (a == "" || codeOK) && (b == "" || nameOK) && (a != "" || b != "") {
				exact = append(exact, c)
			}
			if codeOK || nameOK || (a != "" && strings.Contains(c.Name, a)) || (b != "" && strings.Contains(c.Name, b)) {
				candidates = append(candidates, c)
			}
		}
		x := watchPreviewRow{Line: i + 1, Input: strings.Join(row, " · "), Status: "not_found", Candidates: candidates[:min(15, len(candidates))]}
		if len(exact) == 1 {
			c := exact[0]
			x.Match = &c
			x.Status = "matched"
			if seen[c.Symbol] {
				x.Status = "duplicate"
			} else if c.Watched {
				x.Status = "existing"
			}
			seen[c.Symbol] = true
		} else if len(exact) > 1 {
			x.Status = "ambiguous"
			x.Candidates = exact
		} else if len(candidates) > 0 {
			x.Status = "confirm"
		}
		out = append(out, x)
	}
	return out
}
func (s *Server) watchImportPreview(w http.ResponseWriter, r *http.Request) {
	var b watchImportRequest
	if !decode(w, r, &b) {
		return
	}
	rows, code, name, needs, e := parseWatchPaste(b)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	width := 0
	for _, row := range rows {
		width = max(width, len(row))
	}
	if needs {
		write(w, 200, map[string]any{"selection_required": true, "columns": width, "sample": rows[:min(5, len(rows))], "code_column": code, "name_column": name, "items": []watchPreviewRow{}})
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	ids, e := watchGroupsFor(r.Context(), tx, user(r).ID, b.GroupIDs)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	data, e := tx.Query(r.Context(), `SELECT i.symbol,i.name,i.market,i.kind,COALESCE(i.delisted_on<=CURRENT_DATE,false),(SELECT count(*) FROM watchlist_group_members w WHERE w.user_id=$1 AND w.symbol=i.symbol AND w.group_id=ANY($2))=cardinality($2::bigint[]),
 CASE WHEN i.delisted_on<=CURRENT_DATE THEN 'terminated' WHEN i.listed_on>CURRENT_DATE THEN 'not_listed'
 WHEN EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=i.symbol AND e.kind='suspension' AND e.start_date<=CURRENT_DATE AND (e.resume_date IS NULL OR e.resume_date>CURRENT_DATE)) THEN 'suspended' ELSE 'active' END
 FROM instruments i WHERE i.kind IN ('stock','etf','index','future') ORDER BY i.symbol`, user(r).ID, ids)
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer data.Close()
	catalog := []watchCandidate{}
	for data.Next() {
		var c watchCandidate
		if e = data.Scan(&c.Symbol, &c.Name, &c.Market, &c.Kind, &c.Delisted, &c.Watched, &c.TradingStatus); e != nil {
			s.dbError(w, e)
			return
		}
		catalog = append(catalog, c)
	}
	if e = data.Err(); e != nil {
		s.dbError(w, e)
		return
	}
	items := matchWatchRows(rows, code, name, catalog)
	write(w, 200, map[string]any{"selection_required": false, "columns": width, "code_column": code, "name_column": name, "items": items, "total": len(items)})
}
func (s *Server) watchImport(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Symbols  []string `json:"symbols"`
		GroupIDs []int64  `json:"group_ids"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.Symbols) == 0 || len(b.Symbols) > watchImportLimit {
		fail(w, 400, "請選取1～1,000檔股票")
		return
	}
	unique := map[string]bool{}
	syms := []string{}
	for _, symbol := range b.Symbols {
		if len(symbol) > 32 || strings.TrimSpace(symbol) != symbol || symbol == "" {
			fail(w, 400, "股票代碼格式不正確")
			return
		}
		if !unique[symbol] {
			unique[symbol] = true
			syms = append(syms, symbol)
		}
	}
	sort.Strings(syms)
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	var count int
	if e = tx.QueryRow(r.Context(), `SELECT count(*) FROM instruments WHERE symbol=ANY($1) AND kind IN ('stock','etf','index','future')`, syms).Scan(&count); e != nil {
		s.dbError(w, e)
		return
	}
	if count != len(syms) {
		fail(w, 409, "股票清單已變更，請重新預覽後加入")
		return
	}
	ids, e := watchGroupsFor(r.Context(), tx, user(r).ID, b.GroupIDs)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	var added int
	e = tx.QueryRow(r.Context(), `WITH ins AS(INSERT INTO watchlist_group_members(user_id,group_id,symbol) SELECT $1,g,s FROM unnest($2::bigint[])g CROSS JOIN unnest($3::text[])s ON CONFLICT DO NOTHING RETURNING symbol) SELECT count(DISTINCT symbol) FROM ins`, user(r).ID, ids, syms).Scan(&added)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"added": added, "existing": len(syms) - int(added), "message": fmt.Sprintf("已加入%d檔自選股", added)})
}
