package notify

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/realtime"
	"twstock/internal/research"
)

// 個股提醒 (user, 2026-12-24): the stocks members hold, by their own record or
// at the end of a backtest, looked at once each trading day when the day's
// data is in, and the member told of the ones whose rule holds.

type reminder struct {
	id, user    int64
	symbol      string
	entry, asOf string
	price       float64
	position    []byte
	rule        []byte
	version     int
	checked     string
	hit         bool
}

// reminderLines is how many stocks a message describes.
const reminderLines = 12

// Reminders judges each reminder on the newest day whose data is in, and
// tells of what is new.
func (w *Worker) Reminders(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	day, deadline, err := AutoDay(ctx, w.S, now)
	if err != nil || day == "" {
		return err
	}
	rows, err := w.S.DB.Query(ctx, `SELECT r.id,r.user_id,r.symbol,r.entry_date::text,COALESCE(r.as_of::text,''),r.entry_price,r.position,r.rule,r.version,COALESCE(r.checked_through::text,''),
  EXISTS(SELECT 1 FROM position_reminder_hits h WHERE h.reminder_id=r.id AND h.version=r.version)
 FROM position_reminders r JOIN users u ON u.id=r.user_id JOIN user_modules m ON m.user_id=r.user_id
 WHERE r.enabled AND u.status='active' AND m.value->>'reminders'='true' AND r.entry_date<=$1::date AND (r.checked_through IS NULL OR r.checked_through<$1::date) ORDER BY r.id LIMIT 500`, day)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (r reminder, err error) {
		return r, row.Scan(&r.id, &r.user, &r.symbol, &r.entry, &r.asOf, &r.price, &r.position, &r.rule, &r.version, &r.checked, &r.hit)
	})
	if err != nil {
		return err
	}
	if len(list) > 0 {
		if err = w.arrivals.look(ctx, w.S, day); err != nil {
			return err
		}
	}
	late := !now.Before(deadline)
	for _, r := range list {
		if err := w.reminder(ctx, r, day, now, late); err != nil {
			if ctx.Err() != nil {
				return err
			}
			log.Printf("notify: reminder %d on %s: %v", r.id, day, err)
		}
	}
	return w.tellReminders(ctx, now, deliver)
}

// reminder judges one through day, once what it reads is in or, the morning
// after, with what there is.
func (w *Worker) reminder(ctx context.Context, r reminder, day string, now time.Time, late bool) error {
	var rule research.ReminderRule
	if err := json.Unmarshal(r.rule, &rule); err != nil {
		return err
	}
	if missing, err := w.arrivals.missing(ctx, w.S, rule.Sources(), now, late); err != nil || len(missing) > 0 && !late {
		return err
	}
	pos := research.OwnPosition(r.entry, r.price)
	if r.asOf != "" {
		if err := json.Unmarshal(r.position, &pos); err != nil {
			return err
		}
	}
	days, err := research.FollowPosition(ctx, w.S, r.symbol, pos, r.asOf, day, rule)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, w.S.DB, func(tx pgx.Tx) error {
		// Changed meanwhile: judged again as it is now.
		tag, err := tx.Exec(ctx, `UPDATE position_reminders SET checked_through=$3::date WHERE id=$1 AND version=$2 AND enabled`, r.id, r.version, day)
		if err != nil || tag.RowsAffected() == 0 || len(days) == 0 {
			return err
		}
		last, _ := json.Marshal(days[len(days)-1])
		if _, err = tx.Exec(ctx, `UPDATE position_reminders SET last=$2 WHERE id=$1`, r.id, last); err != nil || r.hit {
			return err
		}
		for i, x := range days {
			// A new rule looks at the newest day alone, then at each day after.
			if r.checked == "" && i < len(days)-1 || r.checked != "" && x.Date <= r.checked {
				continue
			}
			if holds := rule.Holds(x); holds == nil || !*holds {
				continue
			}
			raw, _ := json.Marshal(x)
			_, err = tx.Exec(ctx, `INSERT INTO position_reminder_hits(reminder_id,version,date,rule,day) VALUES($1,$2,$3::date,$4,$5) ON CONFLICT DO NOTHING`, r.id, r.version, x.Date, r.rule, raw)
			return err
		}
		return nil
	})
}

// tellReminders sends each member's new ones in one message.
func (w *Worker) tellReminders(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	type hit struct {
		ID, User     int64
		Symbol, Name string
		Note         string
		Rule, Day    []byte
	}
	// Marked before they are sent: a member is told once, even if it fails.
	rows, err := w.S.DB.Query(ctx, `WITH h AS (UPDATE position_reminder_hits SET told=true WHERE NOT told RETURNING id,reminder_id,rule,day)
 SELECT h.id,r.user_id,r.symbol,COALESCE(i.name,''),r.note,h.rule,h.day FROM h JOIN position_reminders r ON r.id=h.reminder_id LEFT JOIN instruments i ON i.symbol=r.symbol ORDER BY r.user_id,h.id`)
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[hit])
	if err != nil {
		return err
	}
	for len(list) > 0 {
		n := 1
		for n < len(list) && list[n].User == list[0].User {
			n++
		}
		mine := list[:n]
		list = list[n:]
		choices, err := LoadTaskChoices(ctx, w.S, mine[0].User)
		if err != nil {
			return err
		}
		choice := choices[KindReminder]
		if !choice.End {
			continue
		}
		lines, ids := []string{}, []int64{}
		for _, h := range mine {
			var rule research.ReminderRule
			var day research.PositionDay
			if err := json.Unmarshal(h.Rule, &rule); err != nil {
				return err
			}
			if err := json.Unmarshal(h.Day, &day); err != nil {
				return err
			}
			ids = append(ids, h.ID)
			if len(lines) < reminderLines {
				lines = append(lines, ReminderText(strings.TrimSpace(h.Symbol+" "+h.Name), h.Note, rule, day))
			}
		}
		title := "個股提醒：" + strings.SplitN(lines[0], "：", 2)[0]
		if n > 1 {
			title = fmt.Sprintf("個股提醒：%d 檔股票需要查看", n)
		}
		if n > len(lines) {
			lines = append(lines, fmt.Sprintf("另外 %d 檔請看提醒清單。", n-len(lines)))
		}
		d, err := deliver(ctx, Delivery{UserID: mine[0].User, Date: now.In(realtime.Taipei).Format(time.DateOnly), Kinds: choice.Channels, Title: cut(title, 80), Body: cut(strings.Join(lines, "\n"), bodyMax),
			Task: &TaskRef{Kind: KindReminder, Run: ids[0]}})
		if err != nil {
			return err
		}
		if _, err = w.S.DB.Exec(ctx, `UPDATE position_reminder_hits SET delivery_id=$2 WHERE id=ANY($1)`, ids, d.ID); err != nil {
			return err
		}
	}
	return nil
}

// ReminderText is a stock's line: why it is told about, and how it stands.
func ReminderText(stock, note string, rule research.ReminderRule, day research.PositionDay) string {
	why := []string{}
	if rule.Days > 0 && day.Days >= rule.Days {
		why = append(why, fmt.Sprintf("已到第 %d 天", rule.Days))
	}
	if rule.Condition != nil && day.Condition != nil && *day.Condition {
		why = append(why, "提醒條件成立")
	}
	out := fmt.Sprintf("%s：%s，%s 收盤 %s，持有 %d 天，報酬 %s", stock, strings.Join(why, "且"), shortDay(day.Date), grouped(day.Close), day.Days, percent(day.Return, true))
	if note != "" {
		out += "（" + cut(note, 40) + "）"
	}
	return out
}
