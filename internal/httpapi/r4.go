package httpapi

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/analysis"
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
