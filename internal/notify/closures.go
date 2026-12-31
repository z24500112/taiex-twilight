package notify

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/marketcalendar"
	"twstock/internal/realtime"
)

// KindClosure is 股市休市 (user, 2026-12-31): the market does not open, for a
// typhoon as soon as the exchange says so, and for a holiday on the last
// trading day before it.
const KindClosure = "closure"

const (
	// holidayFrom and holidayUntil are the hours of the day before a holiday
	// it is told of in: after the close, and not in the night.
	holidayFrom, holidayUntil = 14 * 60, 21 * 60
	sessionEnd                = 13*60 + 30
)

// Closures tells every member who has it on, once, of a closure ahead.
func (w *Worker) Closures(ctx context.Context, now time.Time, deliver func(context.Context, Delivery) (Delivery, error)) error {
	now = now.In(realtime.Taipei)
	today, minute := now.Format(time.DateOnly), now.Hour()*60+now.Minute()
	calendar, err := marketcalendar.Load(ctx, w.S, now, now.AddDate(0, 0, 14))
	if err != nil {
		return err
	}
	type closure struct{ kind, date, title, body string }
	due := []closure{}
	rows, err := w.S.DB.Query(ctx, `SELECT date::text FROM market_closures WHERE kind='disaster' AND state='confirmed' AND (date>$1::date OR date=$1::date AND $2) AND date<=$1::date+7 ORDER BY date`, today, minute < sessionEnd)
	if err != nil {
		return err
	}
	dates, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, date := range dates {
		d, _ := calendar.Day(date)
		c := closure{kind: "disaster", date: date, title: "股市休市：" + marketcalendar.ShortDate(date) + marketcalendar.ShortName(d) + "休市"}
		c.body = "證交所公告，因" + marketcalendar.ShortName(d) + "，" + marketcalendar.ShortDate(date) + "臺股休市一天。"
		if run := calendar.Closed(date); run != nil && run.Reopens != "" {
			if others := slices.DeleteFunc(slices.Clone(run.Names), func(name string) bool { return name == marketcalendar.ShortName(d) }); len(others) > 0 {
				c.body += "連同" + strings.Join(others, "、") + "，"
			}
			c.body += marketcalendar.ShortDate(run.Reopens) + "恢復開盤。"
		}
		due = append(due, c)
	}
	if day, ok := calendar.Day(today); ok && day.Open != nil && *day.Open && minute >= holidayFrom && minute < holidayUntil {
		if run := calendar.Closed(now.AddDate(0, 0, 1).Format(time.DateOnly)); run != nil && !run.Expected {
			// A typhoon alone was told of when it was announced.
			if first, _ := calendar.Day(run.From); first.Kind != marketcalendar.KindDisaster {
				due = append(due, closure{"holiday", run.From, "股市休市：" + strings.SplitN(run.Text, "，", 2)[0], "今天是放假前最後一個交易日。" + run.Text + "。"})
			}
		}
	}
	if len(due) == 0 {
		return nil
	}
	rows, err = w.S.DB.Query(ctx, `SELECT id FROM users WHERE status='active' ORDER BY id`)
	if err != nil {
		return err
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	for _, c := range due {
		for _, member := range members {
			// Claimed first: it is told once, even if the push then fails.
			var claimed bool
			err := w.S.DB.QueryRow(ctx, `INSERT INTO closure_notices(user_id,date,kind) VALUES($1,$2::date,$3) ON CONFLICT DO NOTHING RETURNING true`, member, c.date, c.kind).Scan(&claimed)
			if err == pgx.ErrNoRows {
				continue
			}
			if err != nil {
				return err
			}
			choices, err := LoadTaskChoices(ctx, w.S, member)
			if err != nil {
				return err
			}
			choice := choices[KindClosure]
			if !choice.End {
				continue
			}
			d, err := deliver(ctx, Delivery{UserID: member, Date: today, Kinds: choice.Channels, Title: cut(c.title, 80), Body: cut(c.body, bodyMax), Task: &TaskRef{Kind: KindClosure, Date: c.date}})
			if err != nil {
				return err
			}
			if _, err = w.S.DB.Exec(ctx, `UPDATE closure_notices SET delivery_id=$4 WHERE user_id=$1 AND date=$2::date AND kind=$3`, member, c.date, c.kind, d.ID); err != nil {
				return err
			}
		}
	}
	return nil
}
