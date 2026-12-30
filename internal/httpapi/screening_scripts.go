package httpapi

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"twstock/internal/pinenotify"
	"twstock/internal/pinetext"
	"twstock/internal/research"
)

// The Pine scripts of 快速選股's 腳本文字 conditions (user, 2026-12-26), whose
// texts the settings of the stock page's K線標籤 are picked from too. A
// condition names a script by its hash: whoever has a template with it, their
// own or a shared one, can run it, and is never shown its source here.

// maxSeenPhrases is how many lines a script really wrote are offered to pick from.
const maxSeenPhrases = 200

// screeningScriptSave keeps a script from the member's library, or one they
// pasted, for conditions to name.
func (s *Server) screeningScriptSave(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ScriptID int64  `json:"script_id"`
		Source   string `json:"source"`
	}
	if !decode(w, r, &in) {
		return
	}
	ctx := r.Context()
	if in.ScriptID != 0 {
		err := s.S.DB.QueryRow(ctx, `SELECT source FROM pine_scripts WHERE id=$1 AND user_id=$2`, in.ScriptID, user(r).ID).Scan(&in.Source)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, 404, "找不到這份腳本")
			return
		}
		if err != nil {
			s.dbError(w, err)
			return
		}
	}
	if err := pinenotify.CheckSource(in.Source); err != nil {
		fail(w, 400, strings.ReplaceAll(err.Error(), "Pine 腳本通知", "這裡"))
		return
	}
	script := pinenotify.SourceHash(in.Source)
	// A script that could not be read before is read again.
	if _, err := s.S.DB.Exec(ctx, `INSERT INTO pine_text_scripts AS s(script,source,created_by) VALUES($1,$2,$3)
		ON CONFLICT (script) DO UPDATE SET analysis_state='pending',created_by=COALESCE(s.created_by,excluded.created_by) WHERE s.analysis_state='failed' OR s.created_by IS NULL`,
		script, in.Source, user(r).ID); err != nil {
		s.dbError(w, err)
		return
	}
	s.writeScreeningScript(ctx, w, 201, user(r).ID, script)
}

func (s *Server) screeningScript(w http.ResponseWriter, r *http.Request) {
	s.writeScreeningScript(r.Context(), w, 200, user(r).ID, r.PathValue("script"))
}

type seenPhrase struct {
	Text   string `json:"text"`
	Stocks int    `json:"stocks"`
}

// writeScreeningScript answers with what a script can write and what it wrote
// on the latest day it was calculated for.
func (s *Server) writeScreeningScript(ctx context.Context, w http.ResponseWriter, status int, uid int64, script string) {
	rows, err := s.S.JSON(ctx, `SELECT jsonb_build_object('script',script,'analysis',analysis,'analysis_state',analysis_state) FROM pine_text_scripts WHERE script=$1`, script)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到這份腳本，請重新選擇")
		return
	}
	out := rows[0]
	found, err := s.S.DB.Query(ctx, `SELECT date::text,texts FROM pine_text_results WHERE script=$1 AND owner IN (0,$2) AND status='ok'
		AND date=(SELECT max(date) FROM pine_text_results WHERE script=$1 AND owner IN (0,$2) AND status='ok')`, script, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	var date string
	var texts []pinetext.Text
	counts := map[string]int{}
	if _, err = pgx.ForEachRow(found, []any{&date, &texts}, func() error {
		for _, line := range pinetext.Lines(texts) {
			counts[line]++
		}
		texts = nil
		return nil
	}); err != nil {
		s.dbError(w, err)
		return
	}
	seen := make([]seenPhrase, 0, len(counts))
	for text, stocks := range counts {
		seen = append(seen, seenPhrase{text, stocks})
	}
	sort.Slice(seen, func(i, j int) bool {
		if seen[i].Stocks != seen[j].Stocks {
			return seen[i].Stocks > seen[j].Stocks
		}
		return seen[i].Text < seen[j].Text
	})
	out["seen"], out["seen_date"], out["service"] = seen[:min(len(seen), maxSeenPhrases)], date, s.pineNotifyService(ctx)
	write(w, status, out)
}

// validateScreenTexts answers and says false where a script of the conditions
// is not here or, for a run, cannot be compiled.
func (s *Server) validateScreenTexts(w http.ResponseWriter, r *http.Request, d research.ScreenDefinition, run bool) bool {
	for _, text := range d.TextScripts() {
		var state string
		err := s.S.DB.QueryRow(r.Context(), `SELECT analysis_state FROM pine_text_scripts WHERE script=$1`, text.Script).Scan(&state)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			fail(w, 400, "找不到腳本「"+text.Name+"」，請重新選擇")
			return false
		case err != nil:
			s.dbError(w, err)
			return false
		case run && state == "failed":
			fail(w, 400, "腳本「"+text.Name+"」無法編譯，請修正後重新選擇")
			return false
		}
	}
	return true
}
