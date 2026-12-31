package httpapi

import (
	"net/http"
	"time"

	"twstock/internal/marketcalendar"
	"twstock/internal/store"
)

// calendarSpan is the longest stretch asked for at once: a year and the days
// that fill its first and last weeks.
const calendarSpan = 400

// marketCalendar is 股市行事曆 (user, 2026-12-31): the days from..to with
// whether the market trades and why not, what else falls on them, and how
// things stand today. Without from and to it is today's word alone, for
// 盤後總覽.
func (s *Server) marketCalendar(w http.ResponseWriter, r *http.Request) {
	q, now := r.URL.Query(), store.TaipeiNow()
	today := now.Format(time.DateOnly)
	near, err := marketcalendar.Load(r.Context(), s.S, now.AddDate(0, 0, -30), now.AddDate(0, 0, 150))
	if err != nil {
		s.dbError(w, err)
		return
	}
	out := map[string]any{"today": today, "summary": near.Summary(today), "first_year": marketcalendar.FirstYear, "published": near.Published}
	if q.Get("from") == "" && q.Get("to") == "" {
		write(w, 200, out)
		return
	}
	from, fromErr := time.Parse(time.DateOnly, q.Get("from"))
	to, toErr := time.Parse(time.DateOnly, q.Get("to"))
	if fromErr != nil || toErr != nil || to.Before(from) || to.After(from.AddDate(0, 0, calendarSpan)) {
		fail(w, 400, "日期無效，或一次查超過 400 天")
		return
	}
	calendar, err := marketcalendar.Load(r.Context(), s.S, from, to)
	if err == nil {
		err = calendar.AddMarket(r.Context(), s.S)
	}
	if err == nil {
		err = calendar.AddWatched(r.Context(), s.S, user(r).ID)
	}
	var updated map[string]*time.Time
	if err == nil {
		updated, err = marketcalendar.Updated(r.Context(), s.S)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	out["from"], out["to"], out["days"], out["updated"] = q.Get("from"), q.Get("to"), calendar.Days(q.Get("from"), q.Get("to")), updated
	write(w, 200, out)
}
