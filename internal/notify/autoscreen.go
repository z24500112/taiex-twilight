package notify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/realtime"
	"twstock/internal/research"
	"twstock/internal/store"
)

// 自動選股通知 (user, 2026-12-23): a 選股範本 a member turned this on for runs on
// the newest day once everything its conditions read is in, and the member is
// told when it starts and, with the stocks as an Excel file, when it is done.

const (
	// MaxAutoScreens is how many templates of a member may run by themselves.
	MaxAutoScreens = 5
	// newDay: before it, the newest day is still the one before today.
	newDay = 14 * 60
	// autoDeadline: a day whose data is not all in by then, the morning after,
	// is not run.
	autoDeadline = 8*60 + 30
	// recount: a source whose import ended short is counted again after it.
	recount = 5 * time.Minute
)

// AutoProblem is why a template cannot run by itself, or "".
func AutoProblem(d research.ScreenDefinition) string {
	if d.Pine != nil {
		return "Pine 選股器的範本不能自動選股"
	}
	if d.HasIntraday() {
		return "條件用到盤中價：全市場的官方分鐘 K 要一到兩天才會補齊，無法在當天自動選股"
	}
	return ""
}

// AutoDay is the newest day a screening can be of at now, and until when its
// data is waited for.
func AutoDay(ctx context.Context, s *store.Store, now time.Time) (day string, deadline time.Time, err error) {
	now = now.In(realtime.Taipei)
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, realtime.Taipei)
	for back := range 21 {
		at := midnight.AddDate(0, 0, -back)
		if back == 0 && now.Hour()*60+now.Minute() < newDay {
			continue
		}
		open, err := tradingDay(ctx, s, at.Format(time.DateOnly))
		if err != nil {
			return "", time.Time{}, err
		}
		if open {
			return at.Format(time.DateOnly), at.AddDate(0, 0, 1).Add(autoDeadline * time.Minute), nil
		}
	}
	return "", time.Time{}, nil
}

// arrivals remembers a day's sources, so that each is counted once it can be
// in and not every half minute.
type arrivals struct {
	day      string
	releases research.Releases
	known    map[string]research.Arrival
	counted  map[string]time.Time
}

// look starts a round: how far the day's import is now.
func (a *arrivals) look(ctx context.Context, s *store.Store, day string) (err error) {
	if a.day != day {
		*a = arrivals{day: day, known: map[string]research.Arrival{}, counted: map[string]time.Time{}}
	}
	a.releases, err = research.DayReleases(ctx, s, day)
	return err
}

// missing are the sources not all in. The ones whose import is still under
// way are counted only when that is asked for.
func (a *arrivals) missing(ctx context.Context, s *store.Store, sources []string, now time.Time, count bool) ([]research.Arrival, error) {
	out := []research.Arrival{}
	for _, id := range sources {
		v, ok := a.known[id]
		if !v.Done && (count || a.releases.Ended(id)) && (!ok || now.Sub(a.counted[id]) >= recount) {
			var err error
			if v, err = research.SourceArrival(ctx, s, id, a.day, a.releases); err != nil {
				return nil, err
			}
			a.known[id], a.counted[id] = v, now
		}
		if !v.Done {
			v.ID, v.Name = id, research.SourceName(id)
			out = append(out, v)
		}
	}
	return out, nil
}

// AutoMissing are the sources of d not all in on day.
func AutoMissing(ctx context.Context, s *store.Store, d research.ScreenDefinition, day string) ([]research.Arrival, error) {
	a := arrivals{}
	if err := a.look(ctx, s, day); err != nil {
		return nil, err
	}
	return a.missing(ctx, s, research.WaitedSources(d), time.Now(), false)
}

type autoScreen struct {
	id, user   int64
	name       string
	definition []byte
	channels   []string
}

// AutoScreens starts each template whose newest day is all in, and gives a day
// up the morning after.
func (w *Worker) AutoScreens(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	var any bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM screening_auto WHERE enabled)`).Scan(&any); err != nil || !any {
		return err
	}
	day, deadline, err := AutoDay(ctx, w.S, now)
	if err != nil || day == "" {
		return err
	}
	rows, err := w.S.DB.Query(ctx, `SELECT s.id,s.user_id,s.name,s.definition,a.channels FROM screening_auto a JOIN screeners s ON s.id=a.screener_id JOIN users u ON u.id=s.user_id
 WHERE a.enabled AND u.status='active' AND (a.last_date IS NULL OR a.last_date<$1::date) ORDER BY s.id`, day)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (autoScreen, error) {
		var a autoScreen
		return a, row.Scan(&a.id, &a.user, &a.name, &a.definition, &a.channels)
	})
	if err != nil || len(list) == 0 {
		return err
	}
	if err = w.arrivals.look(ctx, w.S, day); err != nil {
		return err
	}
	late := !now.Before(deadline)
	for _, a := range list {
		if err := w.autoScreen(ctx, a, day, now, late, deliver); err != nil {
			if ctx.Err() != nil {
				return err
			}
			// The others still start; this one is tried again.
			log.Printf("notify: template %d on %s: %v", a.id, day, err)
		}
	}
	return nil
}

func shortDay(day string) string { return strings.ReplaceAll(day[5:], "-", "/") }

// sourceName leaves out what a source's name explains in brackets.
func sourceName(name string) string {
	name, _, _ = strings.Cut(name, "（")
	return name
}

func (w *Worker) autoScreen(ctx context.Context, a autoScreen, day string, now time.Time, late bool, deliver func(context.Context, Delivery) (Delivery, error)) error {
	var d research.ScreenDefinition
	d.HornLookback = research.DefaultScreen().HornLookback
	if err := json.Unmarshal(a.definition, &d); err != nil {
		return w.autoSkip(ctx, a, day, now, "error", "範本內容無法讀取", deliver)
	}
	problem := AutoProblem(d)
	if err := d.Validate(); problem == "" && err != nil {
		problem = err.Error()
	}
	if problem != "" {
		return w.autoSkip(ctx, a, day, now, "error", problem, deliver)
	}
	sources := research.WaitedSources(d)
	missing, err := w.arrivals.missing(ctx, w.S, sources, now, late)
	if err != nil {
		return err
	}
	if len(missing) > 0 {
		if !late {
			return nil
		}
		parts := []string{}
		for _, m := range missing {
			parts = append(parts, fmt.Sprintf("%s %s／%s 檔", sourceName(m.Name), grouped(float64(m.Have)), grouped(float64(m.Expected))))
		}
		return w.autoSkip(ctx, a, day, now, "missing", strings.Join(parts, "、"), deliver)
	}
	run, total, err := startAuto(ctx, w.S, a, d, day)
	var refused autoRefusal
	switch {
	case errors.As(err, &refused):
		return w.autoSkip(ctx, a, day, now, "error", string(refused), deliver)
	case err != nil:
		return err
	case run == 0:
		return nil // turned off, or started, meanwhile
	}
	names := []string{}
	for _, id := range sources {
		names = append(names, sourceName(research.SourceName(id)))
	}
	_, err = deliver(ctx, Delivery{UserID: a.user, Date: now.In(realtime.Taipei).Format(time.DateOnly), Kinds: a.channels, Title: cut("開始選股："+a.name, 80),
		Body: cut(fmt.Sprintf("%s 的資料已更新完畢（%s），共 %s 檔。", shortDay(day), strings.Join(names, "、"), grouped(float64(total))), 300),
		Task: &TaskRef{Kind: "screening", Run: run, Stage: StageStarted, Screener: a.id}})
	return err
}

// autoRefusal is a reason a template cannot start that its member can mend.
type autoRefusal string

func (r autoRefusal) Error() string { return string(r) }

// startAuto takes the day for the template and records its run, both or
// neither: a day runs once. run is 0 when there was nothing to take.
func startAuto(ctx context.Context, s *store.Store, a autoScreen, d research.ScreenDefinition, day string) (run int64, total int, err error) {
	err = pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE screening_auto SET last_date=$2::date,last_state='run',last_note='',last_run_id=NULL WHERE screener_id=$1 AND enabled AND (last_date IS NULL OR last_date<$2::date)`, a.id, day)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		if d.WatchOnly && d.WatchGroupIDs != nil {
			ids := slices.Compact(slices.Sorted(slices.Values(d.WatchGroupIDs)))
			var n int
			if err = tx.QueryRow(ctx, `SELECT count(*) FROM watchlist_groups WHERE user_id=$1 AND id=ANY($2)`, a.user, ids).Scan(&n); err != nil {
				return err
			}
			if n != len(ids) {
				return autoRefusal("範本選的自選群組已經不在，請重新選擇群組並保存範本")
			}
		}
		var job int64
		run, job, total, err = research.StartScreening(ctx, tx, research.ScreeningStart{User: a.user, Requested: day, Dates: []string{day}, Definition: d,
			Version: research.EngineVersion, Name: a.name, Channels: a.channels})
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE screening_auto SET last_run_id=$2 WHERE screener_id=$1`, a.id, run); err != nil {
			return err
		}
		// Told here, with what it waited for, and not again by Started.
		_, err = tx.Exec(ctx, `INSERT INTO notify_tasks(kind,task_id,outcome) VALUES('screening',$1,'started')`, job)
		return err
	})
	if err != nil {
		return 0, 0, err
	}
	return run, total, nil
}

// autoSkip closes a day without a run and says why, once.
func (w *Worker) autoSkip(ctx context.Context, a autoScreen, day string, now time.Time, state, note string, deliver func(context.Context, Delivery) (Delivery, error)) error {
	tag, err := w.S.DB.Exec(ctx, `UPDATE screening_auto SET last_date=$2::date,last_state=$3,last_note=$4,last_run_id=NULL WHERE screener_id=$1 AND enabled AND (last_date IS NULL OR last_date<$2::date)`, a.id, day, state, note)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	body := fmt.Sprintf("%s 沒有執行：%s。", shortDay(day), strings.TrimRight(note, "。"))
	if state == "missing" {
		body = fmt.Sprintf("%s 的資料到隔天 08:30 還沒有到齊，所以沒有執行：%s。資料補齊後，可以到快速選股按「開始選股」。", shortDay(day), note)
	}
	_, err = deliver(ctx, Delivery{UserID: a.user, Date: now.In(realtime.Taipei).Format(time.DateOnly), Kinds: a.channels, Title: cut("沒有自動選股："+a.name, 80), Body: cut(body, 300),
		Task: &TaskRef{Kind: "screening", Stage: StageSkipped, Screener: a.id}})
	return err
}
