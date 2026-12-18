package jobs

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"twstock/internal/disposition"
	"twstock/internal/store"
)

// The evening's mail: a dry run while the site's switch is off, then one
// mail a member a day with their watchlist stocks' news only; a member who
// turned it off gets none, and an undeliverable one is logged.
func TestDispositionMail(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	var a, b, c int64
	s.DB.QueryRow(ctx, `INSERT INTO users(username,display_name,password_hash,status) VALUES('a','甲',' ','active') RETURNING id`).Scan(&a)
	s.DB.QueryRow(ctx, `INSERT INTO users(username,display_name,password_hash,status) VALUES('b','乙',' ','active') RETURNING id`).Scan(&b)
	s.DB.QueryRow(ctx, `INSERT INTO users(username,display_name,password_hash,status) VALUES('c','丙',' ','active') RETURNING id`).Scan(&c)
	if _, err := s.DB.Exec(ctx, fmt.Sprintf(`INSERT INTO instruments(symbol,name,market,kind) VALUES('3051','力特','twse','stock'),('2485','兆赫','twse','stock'),('2330','台積電','twse','stock');
 INSERT INTO calendar(market,date,is_open,source) VALUES('all','2026-12-11',true,'test');
 INSERT INTO watchlists(user_id,symbol) VALUES(%[1]d,'3051'),(%[1]d,'2485'),(%[2]d,'2330'),(%[3]d,'3051');
 INSERT INTO user_disposition_mail(user_id,enabled) VALUES(%[3]d,false);
 INSERT INTO exchange_dispositions(market,announced_on,symbol,name,condition,measure,period_start,period_end,repeat,day_trade,match_minutes,prepay,content)
  VALUES('twse','2026-12-11','3051','力特','連續三次','第一次處置','2026-12-14','2026-12-18',false,false,2,'partial','');
 INSERT INTO disposition_watch(date,version,symbol,market,name,routes,needs_first,official,situation,level,distance,thresholds,evidence)
  VALUES('2026-12-11','%[4]s','2485','twse','兆赫','{run5}',false,true,'連續四次<br/>十日內五次','中',4,'{"easiest":{"clause":1,"up":true,"price":40.1,"percent":4.2,"reachable":true,"counts":true}}','{}'),
  ('2026-12-11','%[4]s','2330','twse','台積電','{ten6}',false,false,'十日內五次','低',null,'{}','{}');
 INSERT INTO disposition_watch_days(date,version,signature,row_count) VALUES('2026-12-11','%[4]s','x',2);
 INSERT INTO exchange_notice_imports(market,kind,start_date,end_date,imported_at)
  SELECT m,k,'2026-12-11','2026-12-11',now() FROM unnest(ARRAY['twse','tpex']) m,unnest(ARRAY['attention','disposition','candidates']) k`, a, b, c, disposition.Default().ID)); err != nil {
		t.Fatal(err)
	}
	var sent []string
	w := Worker{S: s, DispositionMail: func(_ context.Context, user int64, title, body string) (string, error) {
		if user == b {
			return "", fmt.Errorf("%w：沒有 Email", ErrMailUndeliverable)
		}
		sent = append(sent, title+"\n"+body)
		return "a@example.test", nil
	}}
	tz := store.TaipeiNow().Location()
	if err := w.sendDispositionMail(ctx, time.Date(2026, 12, 11, 22, 0, 0, 0, tz)); err != nil {
		t.Fatal(err)
	}
	var logged int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM disposition_mail_log`).Scan(&logged)
	if logged != 0 {
		t.Fatal("nothing before 22:30")
	}
	evening := time.Date(2026, 12, 11, 22, 40, 0, 0, tz)
	if err := w.sendDispositionMail(ctx, evening); err != nil {
		t.Fatal(err)
	}
	var dry int
	s.DB.QueryRow(ctx, `SELECT count(*) FILTER(WHERE dry_run) FROM disposition_mail_log`).Scan(&dry)
	// 乙's 台積電 is graded 低 and not on the exchange's list: no news. 丙
	// turned the mail off.
	if dry != 1 || len(sent) != 0 {
		t.Fatal(dry, sent)
	}
	var symbols []string
	s.DB.QueryRow(ctx, `SELECT symbols FROM disposition_mail_log WHERE user_id=$1`, a).Scan(&symbols)
	if strings.Join(symbols, ",") != "3051,2485" {
		t.Fatal(symbols)
	}
	// The switch on: the day was logged as a dry run, so it is not sent;
	// the next day's news goes out once.
	s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES('disposition-mail-enabled','true');
 DELETE FROM disposition_mail_log; UPDATE watchlists SET symbol='3051' WHERE user_id=`+fmt.Sprint(b)+`;
 INSERT INTO disposition_watch(date,version,symbol,market,name,routes,needs_first,official,situation,level,distance,thresholds,evidence)
  VALUES('2026-12-11','`+disposition.Default().ID+`','3051','twse','力特','{first3}',true,false,'','高',0,'{}','{}') ON CONFLICT DO NOTHING`)
	if err := w.sendDispositionMail(ctx, evening); err == nil {
		t.Fatal("乙 has no address")
	}
	// The day is claimed: nothing is sent or tried again.
	if err := w.sendDispositionMail(ctx, evening); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || !strings.Contains(sent[0], "自選股處置提醒｜2026/12/11") || !strings.Contains(sent[0], "3051 力特：2026/12/14～2026/12/18，第一次處置（連續三次），約每 2 分鐘撮合一次") ||
		!strings.Contains(sent[0], "2485 兆赫：交易所名單「連續四次，十日內五次」；推論中：收盤達 40.10 元以上（漲 4.20%）就會再列第一款") {
		t.Fatal(sent)
	}
	var failed string
	s.DB.QueryRow(ctx, `SELECT COALESCE(error,'') FROM disposition_mail_log WHERE user_id=$1`, b).Scan(&failed)
	if !strings.Contains(failed, "沒有 Email") {
		t.Fatal(failed)
	}
	if got := NextDayText(&disposition.Option{Clause: 1, Up: true, Price: 23.7, Percent: -3.66}); got != "收盤不低於 23.70 元（跌幅在 3.66% 以內）就會再列第一款" {
		t.Fatal(got)
	}
}
