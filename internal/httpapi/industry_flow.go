package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/industryflow"
	"twstock/internal/store"
)

// 資金流向 (user, 2026-12-24): each industry's trading, move and net buying by
// day or by month, played by the page (web/src/components/IndustryFlow.tsx).

const (
	// flowDays are a year to play and the days its first frame is compared
	// with; flowMonths more than there are.
	flowDays   = 250 + 25
	flowMonths = 240
	// flowSpan is the longest stretch the stocks are asked for.
	flowSpan = 31
)

func (s *Server) industryFlow(w http.ResponseWriter, r *http.Request) {
	unit, limit := r.URL.Query().Get("unit"), flowDays
	switch unit {
	case "", "day":
		unit = "day"
	case "month":
		limit = flowMonths
	default:
		fail(w, 400, "播放單位只有天與月")
		return
	}
	flow, err := industryflow.Read(r.Context(), s.S.DB, unit, limit)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, flow)
}

// industryFlowToday is today's frame, live until the day's own is computed.
func (s *Server) industryFlowToday(w http.ResponseWriter, r *http.Request) {
	names, err := s.heatIndustries.Names(r.Context(), s.S)
	if err != nil {
		s.dbError(w, err)
		return
	}
	now := store.TaipeiNow()
	today, err := industryflow.ReadToday(r.Context(), s.S.DB, now.Format(time.DateOnly), names)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"frame": today, "today": now.Format(time.DateOnly)})
}

// industryFlowStocks are the stocks behind an industry's figures of a day or
// a span, each beside its own days before.
func (s *Server) industryFlowStocks(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	name, from, to := q.Get("industry"), q.Get("from"), q.Get("to")
	start, e1 := time.Parse(time.DateOnly, from)
	end, e2 := time.Parse(time.DateOnly, to)
	if name == "" || e1 != nil || e2 != nil || end.Before(start) || end.Sub(start) >= flowSpan*24*time.Hour {
		fail(w, 400, fmt.Sprintf("請指定產業，以及最多 %d 天的起訖日", flowSpan))
		return
	}
	names, err := s.heatIndustries.Names(r.Context(), s.S)
	if err != nil {
		s.dbError(w, err)
		return
	}
	before := boundedInt(q.Get("before"), 20, 1, 70)
	today := store.TaipeiNow().Format(time.DateOnly)
	var stocks []industryflow.Stock
	live := false
	if from == today && to == today {
		frame, err := industryflow.ReadToday(r.Context(), s.S.DB, today, names)
		if err != nil {
			s.dbError(w, err)
			return
		}
		live = frame != nil && frame.Live
	}
	if live {
		stocks, err = industryflow.LiveStocks(r.Context(), s.S.DB, names, name, today, before)
	} else {
		stocks, err = industryflow.Stocks(r.Context(), s.S.DB, names, name, from, to, before)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	watched, err := s.watchedSymbols(r.Context(), user(r).ID)
	if err != nil {
		s.dbError(w, err)
		return
	}
	mine := []string{}
	for _, x := range stocks {
		if watched[x.Symbol] {
			mine = append(mine, x.Symbol)
		}
	}
	write(w, 200, map[string]any{"industry": name, "from": from, "to": to, "live": live, "stocks": stocks, "watched": mine})
}

// watchedSymbols are the stocks a member watches.
func (s *Server) watchedSymbols(ctx context.Context, member int64) (map[string]bool, error) {
	rows, err := s.S.DB.Query(ctx, `SELECT symbol FROM watchlists WHERE user_id=$1`, member)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, pgx.RowTo[string])
	out := map[string]bool{}
	for _, symbol := range list {
		out[symbol] = true
	}
	return out, err
}
