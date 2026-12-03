package httpapi

import (
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"twstock/internal/importer"
	"twstock/internal/jobs"
	"twstock/internal/store"
)

func (s *Server) importTemplate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="sop-metrics-template.csv"`)
	w.Write([]byte("\xef\xbb\xbf" + importer.Template()))
}
func (s *Server) importList(w http.ResponseWriter, r *http.Request) {
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',id,'filename',filename,'state',state,'summary',summary,'created_at',created_at,'committed_at',committed_at) FROM import_batches WHERE created_by=$1 ORDER BY id DESC LIMIT 30`, user(r).ID)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows})
}
func (s *Server) importPreview(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 21<<20)
	if e := r.ParseMultipartForm(21 << 20); e != nil {
		fail(w, 400, "檔案格式不正確或超過 20 MB")
		return
	}
	defer r.MultipartForm.RemoveAll()
	file, header, e := r.FormFile("file")
	if e != nil {
		fail(w, 400, "請選擇 Excel 或 CSV")
		return
	}
	defer file.Close()
	data, e := io.ReadAll(io.LimitReader(file, (20<<20)+1))
	if e != nil || len(data) > 20<<20 {
		fail(w, 400, "檔案超過 20 MB")
		return
	}
	p, e := importer.Parse(header.Filename, data)
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	if len(p.Records) == 0 {
		fail(w, 400, "檔案沒有有效資料")
		return
	}
	quarantine := 0
	stocks := map[string]bool{}
	for _, row := range p.Records {
		if row.Quarantined {
			quarantine++
		}
		stocks[row.Symbol] = true
	}
	summary := map[string]any{"rows": len(p.Records), "stocks": len(stocks), "quarantined": quarantine, "warnings": p.Warnings, "sheets": p.Sheets}
	b, _ := json.Marshal(p)
	summaryData, _ := json.Marshal(summary)
	var batchID int64
	e = s.S.DB.QueryRow(r.Context(), "INSERT INTO import_batches(filename,file_hash,payload,summary,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id", filepath.Base(header.Filename), p.Hash, b, summaryData, user(r).ID).Scan(&batchID)
	if e != nil {
		s.dbError(w, e)
		return
	}
	sample := p.Records
	if len(sample) > 20 {
		sample = sample[len(sample)-20:]
	}
	write(w, 200, map[string]any{"id": batchID, "summary": summary, "sample": sample})
}
func (s *Server) importCommit(w http.ResponseWriter, r *http.Request) {
	batchID, e := id(r)
	if e != nil {
		fail(w, 400, "匯入編號不正確")
		return
	}
	var body struct {
		AcceptQuarantined bool `json:"accept_quarantined"`
	}
	if !decode(w, r, &body) {
		return
	}
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	var raw []byte
	var filename, state string
	e = tx.QueryRow(r.Context(), "SELECT payload,filename,state FROM import_batches WHERE id=$1 AND created_by=$2 FOR UPDATE", batchID, user(r).ID).Scan(&raw, &filename, &state)
	if e != nil {
		fail(w, 404, "找不到匯入預覽")
		return
	}
	if state != "preview" {
		fail(w, 409, "這批資料已提交")
		return
	}
	var p importer.Preview
	if e = json.Unmarshal(raw, &p); e != nil {
		s.dbError(w, e)
		return
	}
	rev, e := s.S.Revision(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	symbols := map[string]bool{}
	count := 0
	for _, row := range p.Records {
		// Keep known trading dates even when their measurements are quarantined.
		if _, e = tx.Exec(r.Context(), "INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1,true,'excel-dates') ON CONFLICT DO NOTHING", row.Date); e != nil {
			s.dbError(w, e)
			return
		}
		if row.Quarantined && !body.AcceptQuarantined {
			continue
		}
		if len(row.Symbol) > 16 || row.Symbol == "" {
			fail(w, 400, "股票代號格式不正確")
			return
		}
		kind := "stock"
		if strings.HasPrefix(row.Symbol, "00") {
			kind = "etf"
		}
		if _, e = tx.Exec(r.Context(), "INSERT INTO instruments(symbol,name,kind) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", row.Symbol, row.Name, kind); e != nil {
			s.dbError(w, e)
			return
		}
		values, _ := json.Marshal(row.Values)
		if e = store.Raw(r.Context(), tx, "file:"+filename, "metrics", row.Symbol, row.Date, row, rev); e != nil {
			s.dbError(w, e)
			return
		}
		_, e = tx.Exec(r.Context(), `INSERT INTO imported_metrics(symbol,date,profile,values,source,revision) VALUES($1,$2,'excel',$3,$4,$5)
  ON CONFLICT(symbol,date,profile) DO UPDATE SET values=imported_metrics.values||excluded.values,source=excluded.source,revision=excluded.revision`, row.Symbol, row.Date, values, "file:"+filename, rev)
		if e != nil {
			s.dbError(w, e)
			return
		}
		symbols[row.Symbol] = true
		count++
	}
	if count == 0 {
		fail(w, 400, "沒有可匯入的資料，請先修正隔離項目")
		return
	}
	list := []string{}
	for symbol := range symbols {
		list = append(list, symbol)
	}
	sort.Strings(list)
	params, _ := json.Marshal(jobs.Params{Symbols: list, Profile: "excel"})
	var jobID int64
	if e = tx.QueryRow(r.Context(), "INSERT INTO jobs(kind,params,created_by,message) VALUES('recalculate',$1,$2,'檔案匯入後分析重算') RETURNING id", params, user(r).ID).Scan(&jobID); e != nil {
		s.dbError(w, e)
		return
	}
	if _, e = tx.Exec(r.Context(), "UPDATE import_batches SET state='committed',committed_at=now(),summary=summary||jsonb_build_object('committed_rows',$2::int,'accepted_quarantine',$3::boolean) WHERE id=$1", batchID, count, body.AcceptQuarantined); e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	if s.Redis != nil {
		s.Redis.Incr(r.Context(), "query_generation")
	}
	write(w, 202, map[string]any{"job_id": jobID, "rows": count})
}
