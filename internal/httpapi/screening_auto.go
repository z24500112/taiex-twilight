package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/jackc/pgx/v5"
	"twstock/internal/notify"
	"twstock/internal/research"
	"twstock/internal/store"
)

// 自動選股通知 (user, 2026-12-23) of the member's own 選股範本: on or off, where
// it is told, what it waits for and what became of the latest day.

type autoSource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Usual is the clock time it is in by on most days, or "".
	Usual string `json:"usual"`
}

type autoLast struct {
	Date  string `json:"date"`
	State string `json:"state"`
	Note  string `json:"note"`
	Run   *int64 `json:"run"`
	// Of the run: its job's state and, when it is done, its matched stocks.
	RunState string `json:"run_state,omitempty"`
	Matched  *int   `json:"matched,omitempty"`
}

type autoAnswer struct {
	Enabled bool `json:"enabled"`
	// Channels are, until the member has chosen, wherever they can be reached.
	Channels []string `json:"channels"`
	// Problem is why the template, as it is saved, cannot run by itself.
	Problem string       `json:"problem"`
	Sources []autoSource `json:"sources"`
	Limit   int          `json:"limit"`
	Others  int          `json:"others"` // more templates of the member that are on
	Last    *autoLast    `json:"last"`
}

// autoTemplate reads the member's template; false when it answered already.
func (s *Server) autoTemplate(w http.ResponseWriter, r *http.Request) (research.ScreenDefinition, bool) {
	var raw []byte
	d := research.ScreenDefinition{HornLookback: research.DefaultScreen().HornLookback}
	err := s.S.DB.QueryRow(r.Context(), `SELECT definition FROM screeners WHERE id=$1 AND user_id=$2`, pathID(r), user(r).ID).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, 404, sharedScreeners.notFound)
		return d, false
	}
	if err == nil {
		err = json.Unmarshal(raw, &d)
	}
	if err != nil {
		s.dbError(w, err)
		return d, false
	}
	return d, true
}

func (s *Server) screeningAuto(w http.ResponseWriter, r *http.Request) {
	if d, ok := s.autoTemplate(w, r); ok {
		s.writeAuto(w, r, d)
	}
}

func (s *Server) writeAuto(w http.ResponseWriter, r *http.Request, d research.ScreenDefinition) {
	ctx := r.Context()
	out := autoAnswer{Problem: notify.AutoProblem(d), Sources: []autoSource{}, Limit: notify.MaxAutoScreens}
	var last autoLast
	var date *string
	err := s.S.DB.QueryRow(ctx, `SELECT a.enabled,a.channels,a.last_date::text,a.last_state,a.last_note,a.last_run_id,COALESCE(j.state,''),
  CASE WHEN r.completed_at IS NOT NULL THEN (SELECT count(*) FROM screening_results x WHERE x.run_id=r.id AND x.status='matched') END::int
 FROM screening_auto a LEFT JOIN screening_runs r ON r.id=a.last_run_id LEFT JOIN jobs j ON j.id=r.job_id WHERE a.screener_id=$1`, pathID(r)).
		Scan(&out.Enabled, &out.Channels, &date, &last.State, &last.Note, &last.Run, &last.RunState, &last.Matched)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		s.dbError(w, err)
		return
	}
	if out.Channels == nil {
		if out.Channels, err = notify.ReachableKinds(ctx, s.S, user(r).ID); err != nil {
			s.dbError(w, err)
			return
		}
	}
	if date != nil && last.State != "" {
		last.Date = *date
		out.Last = &last
	}
	if err = s.S.DB.QueryRow(ctx, `SELECT count(*) FROM screening_auto WHERE user_id=$1 AND enabled AND screener_id<>$2`, user(r).ID, pathID(r)).Scan(&out.Others); err != nil {
		s.dbError(w, err)
		return
	}
	ids := research.WaitedSources(d)
	usual, err := research.UsualArrivals(ctx, s.S, ids)
	if err != nil {
		s.dbError(w, err)
		return
	}
	for _, id := range ids {
		out.Sources = append(out.Sources, autoSource{ID: id, Name: research.SourceName(id), Usual: usual[id]})
	}
	write(w, 200, out)
}

func (s *Server) screeningAutoSave(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Enabled  bool     `json:"enabled"`
		Channels []string `json:"channels"`
	}
	if !decode(w, r, &in) {
		return
	}
	channels, err := notify.NormalizeKinds(in.Channels)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	d, ok := s.autoTemplate(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	before := ""
	if in.Enabled {
		if problem := notify.AutoProblem(d); problem != "" {
			fail(w, 400, problem)
			return
		}
		if err = d.Validate(); err != nil {
			fail(w, 400, err.Error())
			return
		}
		// A day that is all in already is the member's to run now; so is one
		// nobody waits for any more.
		now := store.TaipeiNow()
		day, deadline, err := notify.AutoDay(ctx, s.S, now)
		if err != nil {
			s.dbError(w, err)
			return
		}
		if day != "" {
			missing, err := notify.AutoMissing(ctx, s.S, d, day)
			if err != nil {
				s.dbError(w, err)
				return
			}
			if len(missing) == 0 || !now.Before(deadline) {
				before = day
			}
		}
	}
	full := false
	err = pgx.BeginFunc(ctx, s.S.DB, func(tx pgx.Tx) error {
		// One choice of a member at a time, for the limit.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id=$1 FOR UPDATE`, user(r).ID); err != nil {
			return err
		}
		if in.Enabled {
			var others int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM screening_auto WHERE user_id=$1 AND enabled AND screener_id<>$2`, user(r).ID, pathID(r)).Scan(&others); err != nil {
				return err
			}
			if full = others >= notify.MaxAutoScreens; full {
				return nil
			}
		}
		_, err := tx.Exec(ctx, `INSERT INTO screening_auto AS a(screener_id,user_id,enabled,channels,last_date,last_state) VALUES($1,$2,$3,$4,NULLIF($5,'')::date,CASE WHEN $5='' THEN '' ELSE 'before' END)
 ON CONFLICT(screener_id) DO UPDATE SET enabled=excluded.enabled,channels=excluded.channels,updated_at=now(),
  last_date=CASE WHEN `+turnedOn+` THEN excluded.last_date ELSE a.last_date END,
  last_state=CASE WHEN `+turnedOn+` THEN 'before' ELSE a.last_state END,
  last_note=CASE WHEN `+turnedOn+` THEN '' ELSE a.last_note END,
  last_run_id=CASE WHEN `+turnedOn+` THEN NULL ELSE a.last_run_id END`, pathID(r), user(r).ID, in.Enabled, channels, before)
		return err
	})
	if err != nil {
		s.dbError(w, err)
		return
	}
	if full {
		fail(w, 409, fmt.Sprintf("最多 %d 個範本自動選股，請先關閉不用的", notify.MaxAutoScreens))
		return
	}
	s.writeAuto(w, r, d)
}

// turnedOn: it was off, and the newest day is one it did not run on.
const turnedOn = `NOT a.enabled AND excluded.enabled AND excluded.last_date IS NOT NULL AND (a.last_date IS NULL OR a.last_date<excluded.last_date)`
