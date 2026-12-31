package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"

	"github.com/jackc/pgx/v5"
)

// marketColumnKey is the shape of a market-list column key. The page owns the
// keys: it skips one it no longer has and adds a new one, so the server checks
// only their shape and keeps the member's order as sent.
var marketColumnKey = regexp.MustCompile(`^[a-z0-9_]{1,32}$`)

// marketColumnsPreference reads or saves the member's market-list columns,
// so that every device the member signs in on shows the same ones. GET
// answers null until the member has arranged them.
func (s *Server) marketColumnsPreference(w http.ResponseWriter, r *http.Request) {
	uid := user(r).ID
	s.columnsPreference(w, r,
		func() ([]byte, error) {
			var b []byte
			e := s.S.DB.QueryRow(r.Context(), `SELECT columns FROM user_market_columns WHERE user_id=$1`, uid).Scan(&b)
			return b, e
		},
		func(b []byte) error {
			_, e := s.S.DB.Exec(r.Context(), `INSERT INTO user_market_columns(user_id,columns) VALUES($1,$2)
		ON CONFLICT(user_id) DO UPDATE SET columns=excluded.columns,updated_at=now()`, uid, b)
			return e
		})
}

// tableColumnPages are the pages whose table columns a member arranges in
// user_table_columns: 當沖 (2026-12-18), 回測結果's round trips (2026-12-31).
var tableColumnPages = map[string]bool{"daytrade": true, "backtest-trips": true}

// tableColumnsPreference reads or saves the member's columns of a page's
// table, as marketColumnsPreference does the market list's.
func (s *Server) tableColumnsPreference(w http.ResponseWriter, r *http.Request) {
	uid, page := user(r).ID, r.PathValue("page")
	if !tableColumnPages[page] {
		fail(w, 404, "沒有這個頁面的欄位設定")
		return
	}
	s.columnsPreference(w, r,
		func() ([]byte, error) {
			var b []byte
			e := s.S.DB.QueryRow(r.Context(), `SELECT columns FROM user_table_columns WHERE user_id=$1 AND page=$2`, uid, page).Scan(&b)
			return b, e
		},
		func(b []byte) error {
			_, e := s.S.DB.Exec(r.Context(), `INSERT INTO user_table_columns(user_id,page,columns) VALUES($1,$2,$3)
		ON CONFLICT(user_id,page) DO UPDATE SET columns=excluded.columns,updated_at=now()`, uid, page, b)
			return e
		})
}

// columnsPreference answers GET with the saved columns (null when there are
// none) and checks and saves a PUT's: 1 to 40 columns, each a key of the
// right shape shown or hidden, no key twice.
func (s *Server) columnsPreference(w http.ResponseWriter, r *http.Request, read func() ([]byte, error), save func([]byte) error) {
	if r.Method == "GET" {
		b, e := read()
		if errors.Is(e, pgx.ErrNoRows) {
			write(w, 200, map[string]any{"columns": nil})
			return
		}
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"columns": json.RawMessage(b)})
		return
	}
	var body struct {
		Columns []struct {
			Key     string `json:"key"`
			Visible *bool  `json:"visible"`
		} `json:"columns"`
	}
	if !decode(w, r, &body) {
		return
	}
	if len(body.Columns) == 0 || len(body.Columns) > 40 {
		fail(w, 400, "欄位設定需有 1 到 40 個欄位")
		return
	}
	type column struct {
		Key     string `json:"key"`
		Visible bool   `json:"visible"`
	}
	columns := make([]column, 0, len(body.Columns))
	seen := map[string]bool{}
	for _, c := range body.Columns {
		if !marketColumnKey.MatchString(c.Key) || c.Visible == nil || seen[c.Key] {
			fail(w, 400, "欄位設定格式錯誤")
			return
		}
		seen[c.Key] = true
		columns = append(columns, column{c.Key, *c.Visible})
	}
	b, _ := json.Marshal(columns)
	if e := save(b); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"columns": columns})
}
