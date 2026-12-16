package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"twstock/internal/disposition"
	"twstock/internal/provider"
)

// MemberMailer mails a member: the address it went to, or an error wrapping
// ErrMailUndeliverable when no later try can succeed.
type MemberMailer func(ctx context.Context, user int64, title, body string) (string, error)

var ErrMailUndeliverable = errors.New("無法寄送")

// dispositionMailSetting is the site's switch (httpapi.DispositionMailSetting):
// while it is off each evening's mails are only logged, as a dry run.
const dispositionMailSetting = "disposition-mail-enabled"

// dispositionMailFrom is when the evening's mail goes: the lists are read
// every half hour from 17:00, and the chips arrive by then.
const dispositionMailFrom = 22*time.Hour + 30*time.Minute

// NextDayText says what the next day's close would need, as the page does.
func NextDayText(o *disposition.Option) string {
	if o == nil {
		return "明天的漲跌停內沒有會計入的情形"
	}
	price := fmt.Sprintf("%.2f", o.Price)
	pct := math.Abs(o.Percent)
	clause := fmt.Sprintf("第%s款", map[int]string{1: "一", 2: "二", 3: "三", 4: "四", 7: "七"}[o.Clause])
	switch {
	case o.Up && o.Percent <= 0:
		return fmt.Sprintf("收盤不低於 %s 元（跌幅在 %.2f%% 以內）就會再列%s", price, pct, clause)
	case o.Up:
		return fmt.Sprintf("收盤達 %s 元以上（漲 %.2f%%）就會再列%s", price, pct, clause)
	case o.Percent >= 0:
		return fmt.Sprintf("收盤不高於 %s 元（漲幅在 %.2f%% 以內）就會再列%s", price, pct, clause)
	}
	return fmt.Sprintf("收盤在 %s 元以下（跌 %.2f%%）就會再列%s", price, pct, clause)
}

func slashDate(d string) string { return strings.ReplaceAll(d, "-", "/") }

// sendDispositionMail mails each member who has not turned it off the
// evening's 處置股 news of their watchlist stocks: those announced for
// disposition that day, and those on the exchanges' candidate lists or
// graded 高 by the default version. One mail a member a day, logged; with the site's switch off
// the log is all.
func (w *Worker) sendDispositionMail(ctx context.Context, now time.Time) error {
	day := now.Format(time.DateOnly)
	midnight, _ := time.ParseInLocation(time.DateOnly, day, now.Location())
	if now.Sub(midnight) < dispositionMailFrom {
		return nil
	}
	var ready, enabled bool
	if err := w.S.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM calendar WHERE market='all' AND is_open AND date=$1::date)
 AND EXISTS(SELECT 1 FROM disposition_watch_days WHERE date=$1::date AND version=$3)
 AND (SELECT count(*) FROM exchange_notice_imports WHERE start_date=$1::date AND end_date=$1::date AND imported_at IS NOT NULL AND error IS NULL)>=6,
 COALESCE((SELECT value='true'::jsonb FROM settings WHERE key=$2),false)`, day, dispositionMailSetting, disposition.Default().ID).Scan(&ready, &enabled); err != nil || !ready {
		return err
	}
	if enabled && w.DispositionMail == nil {
		return nil
	}
	type news struct{ symbol, line string }
	member := map[int64][]news{}
	var order []int64
	rows, err := w.S.DB.Query(ctx, `WITH watched AS(
 SELECT user_id,symbol FROM watchlists UNION SELECT user_id,symbol FROM watchlist_group_members
),members AS(
 SELECT u.id FROM users u WHERE u.status='active' AND COALESCE((SELECT enabled FROM user_disposition_mail m WHERE m.user_id=u.id),true)
 AND NOT EXISTS(SELECT 1 FROM disposition_mail_log l WHERE l.user_id=u.id AND l.date=$1::date)
)
SELECT x.user_id,d.symbol,COALESCE(i.name,d.name),'d',d.period_start::text,d.period_end::text,d.measure,d.condition,d.match_minutes,'',''::text,'{}'::jsonb
 FROM exchange_dispositions d JOIN watched x ON x.symbol=d.symbol JOIN members m ON m.id=x.user_id LEFT JOIN instruments i ON i.symbol=d.symbol
 WHERE d.announced_on=$1::date AND d.condition NOT LIKE '%公司債%'
UNION ALL
SELECT x.user_id,v.symbol,COALESCE(i.name,v.name),'w','','','','',0,v.level,CASE WHEN v.official THEN v.situation ELSE '' END,v.thresholds
 FROM disposition_watch v JOIN watched x ON x.symbol=v.symbol JOIN members m ON m.id=x.user_id LEFT JOIN instruments i ON i.symbol=v.symbol
 WHERE v.date=$1::date AND v.version=$2 AND (v.official OR v.level='高')
ORDER BY 1,4,2`, day, disposition.Default().ID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var user int64
		var symbol, name, kind, start, end, measure, condition, level, official string
		var minutes int
		var raw []byte
		if err = rows.Scan(&user, &symbol, &name, &kind, &start, &end, &measure, &condition, &minutes, &level, &official, &raw); err != nil {
			rows.Close()
			return err
		}
		var line string
		if kind == "d" {
			line = fmt.Sprintf("・%s %s：%s～%s，%s（%s）", symbol, name, slashDate(start), slashDate(end), measure, condition)
			if minutes > 0 {
				line += fmt.Sprintf("，約每 %d 分鐘撮合一次", minutes)
			}
		} else {
			var th disposition.Thresholds
			json.Unmarshal(raw, &th)
			var parts []string
			if official != "" {
				parts = append(parts, "交易所名單「"+provider.CandidateSituation(official)+"」")
			}
			parts = append(parts, "推論"+level+"："+NextDayText(th.Easiest))
			line = fmt.Sprintf("・%s %s：%s", symbol, name, strings.Join(parts, "；"))
		}
		if member[user] == nil {
			order = append(order, user)
		}
		member[user] = append(member[user], news{symbol, kind + line})
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	var failures []error
	for _, user := range order {
		var announced, likely, symbols []string
		seen := map[string]bool{}
		for _, n := range member[user] {
			if n.line[0] == 'd' {
				announced = append(announced, n.line[1:])
			} else {
				likely = append(likely, n.line[1:])
			}
			if !seen[n.symbol] {
				seen[n.symbol] = true
				symbols = append(symbols, n.symbol)
			}
		}
		body := slashDate(day) + " 收盤後，你的自選股有以下處置消息：\n"
		if len(announced) > 0 {
			body += "\n今天公告處置（下一個交易日起生效）：\n" + strings.Join(announced, "\n") + "\n"
		}
		if len(likely) > 0 {
			body += "\n下一個交易日可能進入處置（再被列一次計入的注意就處置）：\n" + strings.Join(likely, "\n") + "\n"
		}
		body += "\n推論依交易所規則與今天的資料估算，僅供參考，實際以交易所公告為準。詳細內容請看網站的「處置股」頁。"
		title := "自選股處置提醒｜" + slashDate(day)
		if !enabled {
			if _, err := w.S.DB.Exec(ctx, `INSERT INTO disposition_mail_log(user_id,date,symbols,dry_run) VALUES($1,$2::date,$3,true) ON CONFLICT DO NOTHING`, user, day, symbols); err != nil {
				return err
			}
			continue
		}
		// Claim the day first: a mail is never sent twice.
		tag, err := w.S.DB.Exec(ctx, `INSERT INTO disposition_mail_log(user_id,date,symbols) VALUES($1,$2::date,$3) ON CONFLICT DO NOTHING`, user, day, symbols)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			continue
		}
		to, err := w.DispositionMail(ctx, user, title, body)
		if err != nil {
			failures = append(failures, fmt.Errorf("member %d: %w", user, err))
			w.S.DB.Exec(ctx, `UPDATE disposition_mail_log SET error=$3 WHERE user_id=$1 AND date=$2::date`, user, day, err.Error())
			continue
		}
		w.S.DB.Exec(ctx, `UPDATE disposition_mail_log SET recipient=$3,sent_at=now() WHERE user_id=$1 AND date=$2::date`, user, day, to)
	}
	return errors.Join(failures...)
}
