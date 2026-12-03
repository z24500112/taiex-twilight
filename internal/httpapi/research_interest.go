package httpapi

import "net/http"

func (s *Server) researchInterest(w http.ResponseWriter, r *http.Request) {
	if user(r).Role != "admin" {
		fail(w, 403, "研究追蹤排程僅限管理者")
		return
	}
	_, err := s.S.DB.Exec(r.Context(), `INSERT INTO research_interest(user_id,symbol) SELECT $1,symbol FROM instruments WHERE symbol=$2 AND kind IN ('stock','etf') ON CONFLICT(user_id,symbol) DO UPDATE SET viewed_at=now()`, user(r).ID, r.PathValue("symbol"))
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
