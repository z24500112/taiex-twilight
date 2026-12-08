package httpapi

import (
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
)

// themePreference reads or saves the member's colour theme, so that every
// device the member signs in on shows the same one. GET answers null until
// the member has chosen.
func (s *Server) themePreference(w http.ResponseWriter, r *http.Request) {
	uid := user(r).ID
	if r.Method == "GET" {
		var theme string
		e := s.S.DB.QueryRow(r.Context(), `SELECT theme FROM user_ui_preferences WHERE user_id=$1`, uid).Scan(&theme)
		if errors.Is(e, pgx.ErrNoRows) {
			write(w, 200, map[string]any{"theme": nil})
			return
		}
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"theme": theme})
		return
	}
	var b struct {
		Theme string `json:"theme"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.Theme != "dark" && b.Theme != "light" && b.Theme != "system" {
		fail(w, 400, "樣式只能是深色、明亮或跟隨系統")
		return
	}
	if _, e := s.S.DB.Exec(r.Context(), `INSERT INTO user_ui_preferences(user_id,theme) VALUES($1,$2)
		ON CONFLICT(user_id) DO UPDATE SET theme=excluded.theme,updated_at=now()`, uid, b.Theme); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"theme": b.Theme})
}
