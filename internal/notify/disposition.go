package notify

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/disposition"
	"twstock/internal/jobs"
	"twstock/internal/realtime"
	"twstock/internal/store"
)

// 處置股推論 (user, 2026-12-23): the stocks that may be put under disposition
// from the next trading day, pushed as soon as the evening's are out.

const (
	// dispositionPushes is how often a day's list is told at most: the first
	// time, and its changes.
	dispositionPushes = 4
	// dispositionLines is how many stocks a message describes.
	dispositionLines = 12
)

// dispositionSources are what a candidate is graded from.
var dispositionSources = []string{"price", "institution", "broker"}

// attentionPublished: both exchanges' attention lists of day are out and
// read, and the other lists with them. No day since 2025-06 had an exchange
// without one, so an empty list is one not published yet.
func attentionPublished(ctx context.Context, s *store.Store, day string) (bool, error) {
	var ok bool
	err := s.DB.QueryRow(ctx, `SELECT count(*) FILTER (WHERE kind='attention' AND row_count>0)=2 AND count(*) FILTER (WHERE kind IN ('disposition','candidates'))=4
 FROM exchange_notice_imports WHERE start_date=$1::date AND end_date=$1::date AND imported_at IS NOT NULL AND error IS NULL`, day).Scan(&ok)
	return ok, err
}

// nextTradingDay is the first trading day after day.
func nextTradingDay(ctx context.Context, s *store.Store, day string) (string, error) {
	at, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return "", err
	}
	for range 21 {
		at = at.AddDate(0, 0, 1)
		open, err := tradingDay(ctx, s, at.Format(time.DateOnly))
		if err != nil {
			return "", err
		}
		if open {
			return at.Format(time.DateOnly), nil
		}
	}
	return "", fmt.Errorf("no trading day after %s", day)
}

type dispositionStock struct {
	symbol, name, level string
	official            bool
	thresholds          disposition.Thresholds
}

// Dispositions tells the members who asked for it the newest day's 處置股推論
// once it is out, and what changed since. Nothing is told once the day it is
// about has opened.
func (w *Worker) Dispositions(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := w.S.DB.Query(ctx, `SELECT c.user_id,c.channels,c.watch_only FROM notify_task_choices c JOIN users u ON u.id=c.user_id WHERE c.kind='disposition' AND c.on_end AND u.status='active' ORDER BY c.user_id`)
	if err != nil {
		return err
	}
	type member struct {
		id       int64
		channels []string
		watch    bool
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (member, error) {
		var m member
		return m, row.Scan(&m.id, &m.channels, &m.watch)
	})
	if err != nil || len(members) == 0 {
		return err
	}
	day, _, err := AutoDay(ctx, w.S, now)
	if err != nil || day == "" {
		return err
	}
	next, err := nextTradingDay(ctx, w.S, day)
	if err != nil {
		return err
	}
	if opens, _ := time.ParseInLocation(time.DateOnly, next, realtime.Taipei); !now.Before(opens.Add(SessionOpen * time.Minute)) {
		return nil
	}
	if ok, err := attentionPublished(ctx, w.S, day); err != nil || !ok {
		return err
	}
	if w.graded != day {
		if err = w.arrivals.look(ctx, w.S, day); err != nil {
			return err
		}
		if missing, err := w.arrivals.missing(ctx, w.S, dispositionSources, now, false); err != nil || len(missing) > 0 {
			return err
		}
		// The worker computes the day as its figures arrive; this makes sure
		// of the last ones.
		if _, err = disposition.Refresh(ctx, w.S, day); err != nil {
			return err
		}
		w.graded = day
	}
	for _, m := range members {
		if err := w.tellDispositions(ctx, m.id, m.channels, m.watch, day, next, now, deliver); err != nil {
			return err
		}
	}
	return nil
}

func (w *Worker) tellDispositions(ctx context.Context, user int64, channels []string, watch bool, day, next string, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	rows, err := w.S.DB.Query(ctx, `SELECT v.symbol,COALESCE(i.name,v.name),v.level,v.official,v.thresholds FROM disposition_watch v LEFT JOIN instruments i ON i.symbol=v.symbol
 WHERE v.date=$1::date AND v.version=$2 AND (NOT $3 OR EXISTS(SELECT 1 FROM watchlists x WHERE x.user_id=$4 AND x.symbol=v.symbol) OR EXISTS(SELECT 1 FROM watchlist_group_members x WHERE x.user_id=$4 AND x.symbol=v.symbol))
 ORDER BY array_position(ARRAY['高','中','低'],v.level),v.distance NULLS LAST,v.symbol`, day, disposition.Default().ID, watch, user)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (dispositionStock, error) {
		var d dispositionStock
		var raw []byte
		if err := row.Scan(&d.symbol, &d.name, &d.level, &d.official, &raw); err != nil {
			return d, err
		}
		return d, json.Unmarshal(raw, &d.thresholds)
	})
	if err != nil {
		return err
	}
	marks := make([]string, len(list))
	for i, d := range list {
		marks[i] = d.symbol + d.level
	}
	snapshot := strings.Join(marks, ",")
	if watch && len(list) == 0 {
		var told bool
		if err = w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM notify_disposition WHERE user_id=$1 AND date=$2::date)`, user, day).Scan(&told); err != nil || !told {
			return err // none of the member's stocks: nothing to tell
		}
	}
	// Claimed first: a list is told once, even if the push then fails.
	var pushes int
	err = w.S.DB.QueryRow(ctx, `INSERT INTO notify_disposition AS n(user_id,date,snapshot) VALUES($1,$2::date,$3)
 ON CONFLICT(user_id,date) DO UPDATE SET snapshot=excluded.snapshot,pushes=n.pushes+1,updated_at=now() WHERE n.snapshot<>excluded.snapshot AND n.pushes<$4 RETURNING pushes`, user, day, snapshot, dispositionPushes).Scan(&pushes)
	if err == pgx.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	title, body := dispositionText(list, day, next, watch, pushes > 1)
	d, err := deliver(ctx, Delivery{UserID: user, Date: now.In(realtime.Taipei).Format(time.DateOnly), Title: title, Body: body, Kinds: channels, Task: &TaskRef{Kind: KindDisposition}})
	if err != nil {
		return err
	}
	_, err = w.S.DB.Exec(ctx, `UPDATE notify_disposition SET delivery_id=$3 WHERE user_id=$1 AND date=$2::date`, user, day, d.ID)
	return err
}

// dispositionText is a day's list as a message: how many of each grade, then
// each stock with what its next close would need.
func dispositionText(list []dispositionStock, day, next string, watch, update bool) (title, body string) {
	whose, again := "", ""
	if watch {
		whose = "自選股"
	}
	if update {
		again = "更新"
	}
	if len(list) == 0 {
		return fmt.Sprintf("處置股推論%s：%s 沒有候選股", again, shortDay(next)), fmt.Sprintf("%s 收盤後，沒有%s再被列一次注意就會處置的股票。", shortDay(day), whose)
	}
	counts := map[string]int{}
	for _, d := range list {
		counts[d.level]++
	}
	parts := []string{}
	for _, level := range []string{"高", "中", "低"} {
		if counts[level] > 0 {
			parts = append(parts, fmt.Sprintf("%s %d 檔", level, counts[level]))
		}
	}
	lines := []string{fmt.Sprintf("%s 收盤後推論，可能性%s。僅供參考，以交易所公告為準。", shortDay(day), strings.Join(parts, "、"))}
	for i, d := range list {
		if i == dispositionLines {
			lines = append(lines, fmt.Sprintf("另有 %d 檔，請到網站的「處置股」查看。", len(list)-i))
			break
		}
		lines = append(lines, fmt.Sprintf("【%s】%s %s：%s", d.level, d.symbol, d.name, jobs.NextDayText(d.thresholds.Easiest)))
	}
	if watch {
		whose = "的自選股"
	}
	return fmt.Sprintf("處置股推論%s：%s 起可能處置%s %d 檔", again, shortDay(next), whose, len(list)), strings.Join(lines, "\n")
}
