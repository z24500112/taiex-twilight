package marketcalendar

import (
	"context"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/store"
)

// FirstYear is where the calendar begins: the exchange's site has the
// schedules from it on.
const FirstYear = 2021

const (
	// watchEvery is how often the notices are read in the hours one can come
	// out, idleEvery in the others.
	watchEvery = 10 * time.Minute
	idleEvery  = 3 * time.Hour
	// scheduleEvery and forecastEvery are how old the lists may get.
	scheduleEvery = 20 * time.Hour
	forecastEvery = 12 * time.Hour
	// unnamed is a closure nobody named yet; it gets its name from the
	// headlines (typhoonName).
	unnamed = "天然災害"
)

// Keeper keeps market_closures and dividend_forecasts; the notify worker runs
// it. A source that cannot be read keeps what it gave and is tried again.
type Keeper struct {
	S      *store.Store
	Source Source
	Now    func() time.Time
}

func (k *Keeper) now() time.Time {
	if k.Now != nil {
		return k.Now().In(Taipei)
	}
	return time.Now().In(Taipei)
}

// Run looks every minute for what is due until ctx ends.
func (k *Keeper) Run(ctx context.Context) {
	failed := map[string]string{}
	for ctx.Err() == nil {
		for name, err := range k.Poll(ctx) {
			// A source that stays down is told of once.
			if text := fmt.Sprint(err); err != nil && ctx.Err() == nil && failed[name] != text {
				log.Printf("行事曆：%s：%v", name, err)
				failed[name] = text
			} else if err == nil {
				delete(failed, name)
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Minute):
		}
	}
}

func statusID(name string) string { return "closures:" + name }

func (k *Keeper) due(ctx context.Context, name string, every time.Duration) (bool, error) {
	var last time.Time
	err := k.S.DB.QueryRow(ctx, `SELECT updated_at FROM market_collector_status WHERE id=$1`, statusID(name)).Scan(&last)
	if err == pgx.ErrNoRows {
		return true, nil
	}
	return err == nil && k.now().Sub(last) >= every, err
}

func (k *Keeper) mark(ctx context.Context, tx interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, name, message string) error {
	var id string
	return tx.QueryRow(ctx, `INSERT INTO market_collector_status(id,updated_at,message) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,message=excluded.message RETURNING id`, statusID(name), k.now(), message).Scan(&id)
}

// watching: the exchange tells of a typhoon the evening before, once 臺北市
// has (by 22:00), or early in the morning.
func watching(now time.Time) bool { return now.Hour() >= 17 || now.Hour() >= 5 && now.Hour() < 9 }

// Poll reads what is due and says how each source it asked did.
func (k *Keeper) Poll(ctx context.Context) map[string]error {
	out := map[string]error{}
	ask := func(name string, every time.Duration, read func() error) {
		if ctx.Err() != nil {
			return
		}
		due, err := k.due(ctx, name, every)
		if err == nil && due {
			err = read()
		} else if err == nil {
			return
		}
		out[name] = err
	}
	now := k.now()
	for year := FirstYear; year <= now.Year()+1; year++ {
		every := scheduleEvery
		if year < now.Year() {
			every = 100 * 365 * 24 * time.Hour // it does not change any more
		}
		name := fmt.Sprintf("%d", year)
		ask(name, every, func() error { return k.schedule(ctx, name, year) })
	}
	every := idleEvery
	if watching(now) {
		every = watchEvery
	}
	ask("work", every, func() error { return k.work(ctx) })
	ask("news", every, func() error { return k.notices(ctx) })
	for _, market := range []string{"twse", "tpex"} {
		ask(market+"-dividends", forecastEvery, func() error { return k.forecasts(ctx, market) })
	}
	if err := k.settle(ctx); err != nil {
		out["settle"] = err
	}
	return out
}

func (k *Keeper) schedule(ctx context.Context, name string, year int) error {
	list, err := k.Source.Schedule(ctx, year)
	if err != nil {
		return err
	}
	if len(list) == 0 {
		if year <= k.now().Year() {
			return fmt.Errorf("休市表沒有內容")
		}
		return k.mark(ctx, k.S.DB, name, "尚未公布")
	}
	if len(list) < 10 {
		return fmt.Errorf("休市表不完整")
	}
	return pgx.BeginFunc(ctx, k.S.DB, func(tx pgx.Tx) error {
		dates := make([]string, len(list))
		for i, c := range list {
			dates[i] = c.Date
			if _, err := tx.Exec(ctx, `INSERT INTO market_closures(date,kind,name,note,source,url,fetched_at) VALUES($1,$2,$3,$4,'twse-schedule',$5,$6)
 ON CONFLICT(date) DO UPDATE SET kind=excluded.kind,state='confirmed',name=excluded.name,note=excluded.note,source=excluded.source,url=excluded.url,fetched_at=excluded.fetched_at
 WHERE market_closures.source='twse-schedule' OR excluded.kind<>'open'`, c.Date, c.Kind, c.Name, c.Note, schedulePage, k.now()); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM market_closures WHERE source='twse-schedule' AND date BETWEEN make_date($1,1,1) AND make_date($1,12,31) AND NOT date=ANY($2::date[])`, year, dates); err != nil {
			return err
		}
		return k.mark(ctx, tx, name, "已公布")
	})
}

// closedAlready: the schedule or the week closes the day anyway.
const closedAlready = `(extract(isodow FROM $1::date)>=6 OR EXISTS(SELECT 1 FROM market_closures WHERE date=$1::date AND kind<>'open' AND source='twse-schedule'))`

func (k *Keeper) notices(ctx context.Context) error {
	now := k.now()
	list, err := k.Source.Notices(ctx, now.AddDate(0, 0, -14), now)
	if err != nil {
		return err
	}
	for _, n := range list {
		var known bool
		if err = k.S.DB.QueryRow(ctx, `SELECT `+closedAlready+` OR EXISTS(SELECT 1 FROM market_closures WHERE date=$1::date AND source='twse-news')`, n.Date).Scan(&known); err != nil {
			return err
		}
		if known {
			continue
		}
		at, err := k.Source.Published(ctx, n.ID)
		if err != nil {
			at = now // the closure matters more than its hour
		}
		if _, err = k.S.DB.Exec(ctx, `INSERT INTO market_closures(date,kind,name,note,source,url,announced_at,fetched_at) VALUES($1,'disaster',$2,'臺北市停止上班，證交所公告全日休市','twse-news',$3,$4,$5)
 ON CONFLICT(date) DO UPDATE SET kind=excluded.kind,state='confirmed',name=CASE WHEN market_closures.kind='disaster' THEN market_closures.name ELSE excluded.name END,note=excluded.note,source=excluded.source,url=excluded.url,announced_at=excluded.announced_at,fetched_at=excluded.fetched_at`,
			n.Date, unnamed, newsPage+n.ID, at, now); err != nil {
			return err
		}
	}
	return k.mark(ctx, k.S.DB, "news", "")
}

// work marks the days 臺北市 stops work as expected to be closed, and takes
// back one it no longer does.
func (k *Keeper) work(ctx context.Context) error {
	w, err := k.Source.Work(ctx)
	if err != nil {
		return err
	}
	today := k.now().Format(time.DateOnly)
	if w.Day != today {
		// Around midnight the page is still yesterday's.
		if at, err := time.Parse(time.DateOnly, w.Day); err != nil || at.AddDate(0, 0, 1).Format(time.DateOnly) != today {
			return fmt.Errorf("停班頁不是今天的")
		}
		return nil
	}
	tomorrow := k.now().AddDate(0, 0, 1).Format(time.DateOnly)
	for _, day := range []struct {
		date  string
		stops bool
	}{{today, w.Today}, {tomorrow, w.Tomorrow}} {
		if !day.stops {
			if _, err = k.S.DB.Exec(ctx, `DELETE FROM market_closures WHERE date=$1::date AND source='dgpa'`, day.date); err != nil {
				return err
			}
			continue
		}
		if _, err = k.S.DB.Exec(ctx, `INSERT INTO market_closures(date,kind,state,name,note,source,url,announced_at,fetched_at)
 SELECT $1::date,'disaster','expected',$2,'臺北市已宣布停止上班，依規定當天休市，等證交所公告','dgpa',$3,$4,$4 WHERE NOT `+closedAlready+`
 ON CONFLICT(date) DO UPDATE SET kind=excluded.kind,state=excluded.state,name=excluded.name,note=excluded.note,source=excluded.source,url=excluded.url,announced_at=excluded.announced_at,fetched_at=excluded.fetched_at WHERE market_closures.kind='open'`,
			day.date, unnamed, workURL, k.now()); err != nil {
			return err
		}
	}
	return k.mark(ctx, k.S.DB, "work", "")
}

func (k *Keeper) forecasts(ctx context.Context, market string) error {
	list, err := k.Source.Forecasts(ctx, market)
	if err != nil {
		return err
	}
	if len(list) == 0 {
		return fmt.Errorf("除權息預告表沒有內容")
	}
	return pgx.BeginFunc(ctx, k.S.DB, func(tx pgx.Tx) error {
		// The list is the whole of what is coming: one that left it was put
		// off or called off.
		first := slices.MinFunc(list, func(a, b Forecast) int { return strings.Compare(a.Date, b.Date) }).Date
		if _, err := tx.Exec(ctx, `DELETE FROM dividend_forecasts WHERE market=$1 AND date>=$2::date`, market, first); err != nil {
			return err
		}
		for _, f := range list {
			if _, err := tx.Exec(ctx, `INSERT INTO dividend_forecasts(market,symbol,date,kind,name,cash,stock,fetched_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(market,symbol,date) DO UPDATE SET kind=excluded.kind,cash=excluded.cash,stock=excluded.stock`,
				f.Market, f.Symbol, f.Date, f.Kind, f.Name, f.Cash, f.Stock, k.now()); err != nil {
				return err
			}
		}
		return k.mark(ctx, tx, market+"-dividends", "")
	})
}

// settle ends what a day's news began: it names the typhoon, tells the site's
// own calendars of a closure from today on, and drops an expected one the
// exchange never told of.
func (k *Keeper) settle(ctx context.Context) error {
	now := k.now()
	today := now.Format(time.DateOnly)
	if _, err := k.S.DB.Exec(ctx, `DELETE FROM market_closures WHERE state='expected' AND date<$1::date`, today); err != nil {
		return err
	}
	rows, err := k.S.DB.Query(ctx, `SELECT date::text,name,state,announced_at FROM market_closures WHERE kind='disaster' AND date>=$1::date-2 ORDER BY date`, today)
	if err != nil {
		return err
	}
	type closure struct {
		date, name, state string
		at                *time.Time
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (closure, error) {
		var c closure
		return c, row.Scan(&c.date, &c.name, &c.state, &c.at)
	})
	if err != nil {
		return err
	}
	for _, c := range list {
		if c.name == unnamed && c.at != nil {
			name, err := typhoonName(ctx, k.S, c.at.Add(-24*time.Hour), c.at.Add(24*time.Hour))
			if err != nil {
				return err
			}
			if name != "" {
				if _, err = k.S.DB.Exec(ctx, `UPDATE market_closures SET name=$2 WHERE date=$1::date`, c.date, name+"颱風"); err != nil {
					return err
				}
				c.name = name + "颱風"
			}
		}
		if c.state == "confirmed" && c.date >= today {
			if err = Close(ctx, k.S, c.date, c.name); err != nil {
				return err
			}
		}
	}
	return nil
}

// Close tells the calendars the rest of the site goes by that the market does
// not open on date: the quotes, the scans, the self-started screenings and
// the evening's imports then take the day as any other holiday.
func Close(ctx context.Context, s *store.Store, date, name string) error {
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO market_holidays(date,description) VALUES($1,$2) ON CONFLICT(date) DO UPDATE SET description=excluded.description WHERE market_holidays.description<>excluded.description`, date, name+"休市"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO calendar(market,date,is_open,source) VALUES('all',$1,false,'twse-news') ON CONFLICT(market,date) DO UPDATE SET is_open=false,source=excluded.source WHERE calendar.is_open`, date); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO market_calendar(date,is_open,source) VALUES($1,false,'已確認市場休市') ON CONFLICT(date) DO UPDATE SET is_open=false,source=excluded.source,updated_at=now() WHERE market_calendar.is_open`, date)
		return err
	})
}

var (
	beforeTyphoon = regexp.MustCompile(`(\p{Han}{2,3})颱風`)
	afterTyphoon  = regexp.MustCompile(`颱風(\p{Han}{2,3})`)
)

// typhoonName is what the headlines about a closure call the typhoon, "" when
// they do not agree on one.
func typhoonName(ctx context.Context, s *store.Store, from, to time.Time) (string, error) {
	rows, err := s.DB.Query(ctx, `SELECT DISTINCT title FROM news_items WHERE published_at BETWEEN $1 AND $2 AND title LIKE '%颱風%'`, from, to)
	if err != nil {
		return "", err
	}
	titles, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", err
	}
	return namedIn(titles), nil
}

// What stands beside 「颱風」 without being its name: a first or last
// character no name has there, and words of the headlines themselves.
const (
	notFirst = "受因強中輕颱和及與跟今明昨逢遇隨應為就被讓躲避防抗迎的有個是對在又再放假日來侵影過警眼尾季登路動災期造將夜後前"
	notLast  = "受因強烈度的個是在又放假天日來侵影過警眼尾季登災期造將後前大小說致使等"
)

var notNames = []string{"台股", "臺股", "股市", "台灣", "臺灣", "台北", "臺北", "北市", "證交", "休市", "停市", "開市", "停班", "停課", "今年", "去年", "本周", "本週", "強颱", "秋颱", "雙颱", "北部", "南部", "全台", "民眾", "投資"}

func namedIn(titles []string) string {
	votes := map[string]int{}
	for _, title := range titles {
		seen := map[string]bool{}
		add := func(name []rune) {
			if len(name) < 2 || strings.ContainsRune(notFirst, name[0]) || strings.ContainsRune(notLast, name[len(name)-1]) || seen[string(name)] {
				return
			}
			for _, word := range notNames {
				if strings.Contains(string(name), word) {
					return
				}
			}
			seen[string(name)] = true
			votes[string(name)]++
		}
		for _, m := range beforeTyphoon.FindAllStringSubmatch(title, -1) {
			name := []rune(m[1])
			add(name)
			if len(name) == 3 {
				add(name[1:])
			}
		}
		for _, m := range afterTyphoon.FindAllStringSubmatch(title, -1) {
			name := []rune(m[1])
			if name[0] == '天' && len(name) == 3 && !strings.ContainsRune(notLast, name[2]) {
				continue // 「颱風天股市…」
			}
			add(name)
			if len(name) == 3 {
				add(name[:2])
			}
		}
	}
	best := ""
	for name, n := range votes {
		// A part of a longer name has its votes too: 「山陀兒」 over 「陀兒」.
		if n >= 2 && (best == "" || n > votes[best] || n == votes[best] && (len(name) > len(best) || len(name) == len(best) && name < best)) {
			best = name
		}
	}
	return best
}
