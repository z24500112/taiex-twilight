package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/analysis"
	"twstock/internal/r4"
)

// r4Reading serves the R4 崩盤破底反轉判讀 of a trading day for the index and
// TX futures page: the reading of the date asked for, or of the latest
// earlier day with one, and the first later day still waiting for data.
// Without a date it serves the latest reading.
func (s *Server) r4Reading(w http.ResponseWriter, r *http.Request) {
	date := r.URL.Query().Get("date")
	if date != "" && !analysis.ValidDate(date) {
		fail(w, 400, "日期格式錯誤")
		return
	}
	ctx := r.Context()
	var first, latest *string
	if e := s.S.DB.QueryRow(ctx, `SELECT min(date)::text,max(date)::text FROM r4_daily`).Scan(&first, &latest); e != nil {
		s.dbError(w, e)
		return
	}
	out := map[string]any{"requested_date": nil, "first_date": first, "latest_date": latest, "reading": nil, "pending": nil}
	if date != "" {
		out["requested_date"] = date
	} else {
		date = "9999-12-31"
	}
	var asOf string
	var payload json.RawMessage
	e := s.S.DB.QueryRow(ctx, `SELECT date::text,payload FROM r4_daily WHERE date<=$1::date ORDER BY date DESC LIMIT 1`, date).Scan(&asOf, &payload)
	if e != nil && e != pgx.ErrNoRows {
		s.dbError(w, e)
		return
	}
	if e == nil {
		out["reading"] = payload
	}
	var pending struct {
		Date        string    `json:"date"`
		Missing     []string  `json:"missing"`
		Reason      string    `json:"reason"`
		Attempts    int       `json:"attempts"`
		NextAttempt time.Time `json:"next_attempt"`
	}
	e = s.S.DB.QueryRow(ctx, `SELECT date::text,missing,reason,attempts,next_attempt FROM r4_runs
     WHERE date>COALESCE($1::date,'-infinity'::date) AND date<=$2::date ORDER BY date LIMIT 1`, nullable(asOf), date).
		Scan(&pending.Date, &pending.Missing, &pending.Reason, &pending.Attempts, &pending.NextAttempt)
	if e != nil && e != pgx.ErrNoRows {
		s.dbError(w, e)
		return
	}
	if e == nil {
		out["pending"] = pending
	}
	write(w, 200, out)
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// r4ExportCache keeps a few built workbooks; building one takes seconds.
type r4ExportCache struct {
	mu    sync.Mutex
	keys  []string
	files map[string][]byte
}

func (c *r4ExportCache) get(key string) []byte {
	return c.files[key]
}

func (c *r4ExportCache) put(key string, b []byte) {
	if c.files == nil {
		c.files = map[string][]byte{}
	}
	c.files[key] = b
	c.keys = append(c.keys, key)
	for len(c.keys) > 4 {
		delete(c.files, c.keys[0])
		c.keys = c.keys[1:]
	}
}

// r4Export serves the R4 workbook (the accepted 暮盤_R4_崩盤破底反轉判讀.xlsx
// filled through a trading day): the day asked for, or the latest earlier
// day with a reading; without a date the latest reading.
func (s *Server) r4Export(w http.ResponseWriter, r *http.Request) {
	date := r.URL.Query().Get("date")
	if date != "" && !analysis.ValidDate(date) {
		fail(w, 400, "日期格式錯誤")
		return
	}
	if date == "" {
		date = "9999-12-31"
	}
	ctx := r.Context()
	repo := r4.Repo{DB: s.S.DB}
	var asOf string
	e := s.S.DB.QueryRow(ctx, `SELECT date::text FROM r4_daily WHERE date<=$1::date ORDER BY date DESC LIMIT 1`, date).Scan(&asOf)
	if e == pgx.ErrNoRows {
		fail(w, 404, "這一天之前尚無 R4 判讀")
		return
	}
	if e != nil {
		s.dbError(w, e)
		return
	}
	s.r4Exports.mu.Lock()
	defer s.r4Exports.mu.Unlock()
	template, digest, e := repo.Workbook(ctx)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if template == nil {
		fail(w, 409, "尚未匯入 R4 Excel 範本，請管理者先匯入")
		return
	}
	var inputs int
	var computed string
	if e = s.S.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM r4_inputs WHERE date<=$1::date),
     (SELECT COALESCE(max(computed_at)::text,'') FROM r4_daily WHERE date<=$1::date)`, asOf).Scan(&inputs, &computed); e != nil {
		s.dbError(w, e)
		return
	}
	key := fmt.Sprintf("%s|%d|%s|%s|%s", asOf, inputs, computed, digest, r4.EngineVersion)
	file := s.r4Exports.get(key)
	if file == nil {
		if file, e = s.buildR4Workbook(ctx, repo, template, asOf); e != nil {
			log.Printf("r4 export %s: %v", asOf, e)
			fail(w, 500, "R4 Excel 產生失敗，請稍後再試")
			return
		}
		s.r4Exports.put(key, file)
	}
	name := "暮盤_R4_崩盤破底反轉判讀_" + strings.ReplaceAll(asOf, "-", "") + ".xlsx"
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="R4_%s.xlsx"; filename*=UTF-8''%s`,
		strings.ReplaceAll(asOf, "-", ""), url.PathEscape(name)))
	w.Header().Set("Content-Length", strconv.Itoa(len(file)))
	w.Write(file)
}

func (s *Server) buildR4Workbook(ctx context.Context, repo r4.Repo, template []byte, asOf string) ([]byte, error) {
	inputs, e := repo.Inputs(ctx)
	if e != nil {
		return nil, e
	}
	var rows []r4.Row
	for _, row := range inputs {
		if row.Date <= asOf {
			rows = append(rows, row)
		}
	}
	labels, e := repo.Labels(ctx)
	if e != nil {
		return nil, e
	}
	sources, e := repo.Sources(ctx)
	if e != nil {
		return nil, e
	}
	res, e := r4.Compute(rows)
	if e != nil {
		return nil, e
	}
	rep, e := res.Report(labels)
	if e != nil {
		return nil, e
	}
	return r4.FillWorkbook(template, rep, r4.WorkbookInfo{Sources: sources, Through: r4.FrozenThrough, Generated: time.Now()})
}
