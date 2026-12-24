package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
)

// strategyModules are the optional parts of 策略研究 and 回測結果 a member
// turns on (user, 2026-12-24); all are off until then.
var strategyModules = []string{"conditions", "combos", "reminders"}

func (s *Server) userModules(ctx context.Context, uid int64) (map[string]bool, error) {
	out := map[string]bool{}
	for _, name := range strategyModules {
		out[name] = false
	}
	var raw []byte
	err := s.S.DB.QueryRow(ctx, `SELECT value FROM user_modules WHERE user_id=$1`, uid).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	saved := map[string]bool{}
	if err = json.Unmarshal(raw, &saved); err != nil {
		return nil, err
	}
	for name := range out {
		out[name] = saved[name]
	}
	return out, nil
}

// modulePreferences reads the member's modules, or turns the ones named on
// or off and leaves the others as they are.
func (s *Server) modulePreferences(w http.ResponseWriter, r *http.Request) {
	uid := user(r).ID
	if r.Method != "GET" {
		var b struct {
			Modules map[string]bool `json:"modules"`
		}
		if !decode(w, r, &b) {
			return
		}
		known, err := s.userModules(r.Context(), uid)
		if err != nil {
			s.dbError(w, err)
			return
		}
		for name := range b.Modules {
			if _, ok := known[name]; !ok {
				fail(w, 400, "沒有這個功能模組")
				return
			}
		}
		if len(b.Modules) == 0 {
			fail(w, 400, "請選擇要變更的功能模組")
			return
		}
		raw, _ := json.Marshal(b.Modules)
		if _, err = s.S.DB.Exec(r.Context(), `INSERT INTO user_modules(user_id,value) VALUES($1,$2)
			ON CONFLICT(user_id) DO UPDATE SET value=user_modules.value||excluded.value,updated_at=now()`, uid, raw); err != nil {
			s.dbError(w, err)
			return
		}
	}
	modules, err := s.userModules(r.Context(), uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"modules": modules})
}
