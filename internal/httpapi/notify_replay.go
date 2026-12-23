package httpapi

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"twstock/internal/research"
	"twstock/internal/store"
)

// 回放測試 (user, 2026-12-23): a rule, saved or not, on one stock's last
// trading days as its scans would have judged them, for the member to see
// that it does what they mean. Nothing is recorded or sent.

const (
	// replayScans is how many scans a request may judge, replayDays the most days.
	replayScans  = 1700
	replayDays   = 30
	replayChart  = 90
	replayAtOnce = 4
)

type replayRequest struct {
	Definition research.ScreenDefinition `json:"definition"`
	Interval   int                       `json:"interval_minutes"`
	Start      string                    `json:"start_time"`
	End        string                    `json:"end_time"`
	Symbol     string                    `json:"symbol"`
	Days       int                       `json:"days"`
	Date       string                    `json:"date"`
}

// replayDay is what a rule did on one day.
type replayDay struct {
	Date string `json:"date"`
	// Source: official, sampled or none.
	Source  string `json:"source"`
	Scans   int    `json:"scans"`
	Matched int    `json:"matched"`
	// Fired is the scan that would have told, the first that matched.
	Fired *research.LiveScan `json:"fired"`
	Error string             `json:"error,omitempty"`
}

// replayTimes are a rule's scans of a day.
func replayTimes(start, end string, interval int) []string {
	from, err1 := time.Parse("15:04", start)
	to, err2 := time.Parse("15:04", end)
	out := []string{}
	if err1 != nil || err2 != nil || interval < 1 {
		return out
	}
	for t := from; !t.After(to) && len(out) < 300; t = t.Add(time.Duration(interval) * time.Minute) {
		out = append(out, t.Format("15:04"))
	}
	return out
}

// replaySetup checks a request and finds its stock and trading days.
func (s *Server) replaySetup(w http.ResponseWriter, r *http.Request) (in replayRequest, inst research.Instrument, times, days []string, inScope, ok bool) {
	if !decode(w, r, &in) {
		return
	}
	in.Symbol = strings.ToUpper(strings.TrimSpace(in.Symbol))
	if in.Symbol == "" {
		fail(w, 400, "請選一檔股票")
		return
	}
	if err := in.Definition.ValidateLive(); err != nil {
		fail(w, 400, err.Error())
		return
	}
	if times = replayTimes(in.Start, in.End, in.Interval); len(times) == 0 {
		fail(w, 400, "掃描頻率或時段不正確")
		return
	}
	today := store.TaipeiNow().Format(time.DateOnly)
	d := in.Definition
	d.Symbols, d.WatchOnly, d.WatchGroupIDs, d.CapitalTiers, d.IncludeETF = []string{in.Symbol}, false, nil, nil, true
	d.Markets = []string{"twse", "tpex", "emerging"}
	found, err := research.ScreenUniverse(r.Context(), s.S.DB, d, today, user(r).ID, nil)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if len(found) == 0 || found[0].Market == "unknown" {
		fail(w, 404, "找不到這檔股票")
		return
	}
	inst = found[0]
	// Whether the rule itself would look at it.
	scope, err := research.ScreenUniverse(r.Context(), s.S.DB, in.Definition, today, user(r).ID, nil)
	if err != nil {
		s.dbError(w, err)
		return
	}
	for _, one := range scope {
		inScope = inScope || one.Symbol == inst.Symbol
	}
	end := today
	if in.Date != "" {
		if _, err := time.Parse(time.DateOnly, in.Date); err != nil || in.Date > today {
			fail(w, 400, "日期不正確")
			return
		}
		end = in.Date
	}
	rows, err := s.S.DB.Query(r.Context(), `SELECT date::text FROM (SELECT date FROM (
		SELECT date FROM calendar WHERE is_open AND date BETWEEN $1::date-90 AND $1::date
		UNION SELECT date FROM prices WHERE symbol=$2 AND date BETWEEN $1::date-90 AND $1::date) d ORDER BY date DESC LIMIT 60) x ORDER BY date`, end, inst.Symbol)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var day string
		if err := rows.Scan(&day); err != nil {
			s.dbError(w, err)
			return
		}
		days = append(days, day)
	}
	if err := rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	if len(days) == 0 {
		fail(w, 409, "這檔股票沒有交易日資料")
		return
	}
	ok = true
	return
}

// notifyReplay runs a rule over one stock's last days.
func (s *Server) notifyReplay(w http.ResponseWriter, r *http.Request) {
	in, inst, times, days, inScope, ok := s.replaySetup(w, r)
	if !ok {
		return
	}
	n := in.Days
	if n < 1 || n > replayDays {
		n = 20
	}
	n = min(n, len(days), max(1, replayScans/len(times)))
	list := days[len(days)-n:]
	out := make([]replayDay, len(list))
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	next := make(chan int)
	var wait sync.WaitGroup
	for range replayAtOnce {
		wait.Go(func() {
			for i := range next {
				out[i] = s.replayOne(ctx, in.Definition, inst, list[i], days, times)
			}
		})
	}
	for i := range list {
		next <- i
	}
	close(next)
	wait.Wait()
	if ctx.Err() != nil && r.Context().Err() == nil {
		fail(w, 503, "回放花太久了，請縮短天數或拉長掃描頻率再試")
		return
	}
	daily, err := s.replayDaily(r.Context(), inst.Symbol, days[len(days)-1])
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"symbol": inst.Symbol, "name": inst.Name, "market": inst.Market, "in_scope": inScope, "days": out, "daily": daily, "scans_a_day": len(times)})
}

// replayOne judges a day until the rule would have told.
func (s *Server) replayOne(ctx context.Context, d research.ScreenDefinition, inst research.Instrument, date string, days, times []string) replayDay {
	out := replayDay{Date: date}
	replay, err := research.NewLiveReplay(ctx, s.S, d, inst, date, days)
	if err != nil {
		out.Error = "這一天的資料讀取失敗"
		return out
	}
	out.Source = replay.Source
	if out.Source == "none" {
		return out
	}
	for _, at := range times {
		scan, err := replay.Scan(ctx, at)
		if err != nil {
			out.Error = "這一天的資料讀取失敗"
			return out
		}
		out.Scans++
		if scan.Status == "matched" {
			out.Matched++
			out.Fired = &scan
			break
		}
	}
	return out
}

// notifyReplayDay is every scan of one day, with the day's minutes.
func (s *Server) notifyReplayDay(w http.ResponseWriter, r *http.Request) {
	in, inst, times, days, inScope, ok := s.replaySetup(w, r)
	if !ok {
		return
	}
	date := days[len(days)-1]
	if in.Date != "" && date != in.Date {
		fail(w, 409, "這一天不是交易日")
		return
	}
	replay, err := research.NewLiveReplay(r.Context(), s.S, in.Definition, inst, date, days)
	if err != nil {
		s.dbError(w, err)
		return
	}
	scans := []research.LiveScan{}
	if replay.Source != "none" {
		for _, at := range times {
			scan, err := replay.Scan(r.Context(), at)
			if err != nil {
				s.dbError(w, err)
				return
			}
			scans = append(scans, scan)
		}
	}
	minutes, reference := replay.Minutes()
	write(w, 200, map[string]any{"symbol": inst.Symbol, "name": inst.Name, "in_scope": inScope, "date": date, "source": replay.Source, "scans": scans, "minutes": minutes, "reference": reference})
}

// replayDaily are the days before and in the replay, for its chart.
func (s *Server) replayDaily(ctx context.Context, symbol, end string) ([]map[string]any, error) {
	return s.S.JSON(ctx, `SELECT jsonb_build_object('date',date,'open',open,'high',high,'low',low,'close',close,'change',change,'volume',volume) FROM (
		SELECT date,open,high,low,close,change,volume FROM prices WHERE symbol=$1 AND date<=$2::date AND close>0 ORDER BY date DESC LIMIT $3) p ORDER BY date`, symbol, end, replayChart)
}
