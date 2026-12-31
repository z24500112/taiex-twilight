package marketcalendar

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/marketdata"
	"twstock/internal/store"
	"twstock/internal/valuation"
)

// Day is one day of the calendar.
type Day struct {
	Date string `json:"date"`
	// Open: the stock market trades. nil when the exchange has not published
	// the year.
	Open *bool `json:"open"`
	// Kind is why not, or KindOpen for a trading day the schedule names;
	// "weekend" for one nothing else closes.
	Kind string `json:"kind,omitempty"`
	// Expected: 臺北市 stops work, and the exchange has not said yet that it
	// does not open. Open stays true until it does.
	Expected bool   `json:"expected,omitempty"`
	Name     string `json:"name,omitempty"`
	Note     string `json:"note,omitempty"`
	URL      string `json:"url,omitempty"`
	// AnnouncedAt is when the exchange said so, of a typhoon's day.
	AnnouncedAt *time.Time `json:"announced_at,omitempty"`
	Events      []Event    `json:"events,omitempty"`
}

// KindWeekend is a Saturday or Sunday that is no holiday besides.
const KindWeekend = "weekend"

func (d Day) closed() bool { return d.Open != nil && !*d.Open }

// The kinds of what else falls on a day.
const (
	EventExpiry     = "expiry"
	EventRevenue    = "revenue"
	EventReport     = "report"
	EventDividend   = "dividend"
	EventConference = "conference"
)

// Event is something of a day besides its trading. MovedFrom is the day it
// would have been without the closure that put it off.
type Event struct {
	Kind      string `json:"kind"`
	Title     string `json:"title"`
	Note      string `json:"note,omitempty"`
	Symbol    string `json:"symbol,omitempty"`
	Name      string `json:"name,omitempty"`
	MovedFrom string `json:"moved_from,omitempty"`
}

// Calendar is a stretch of days, with more on both sides than it was asked for
// so that what is put off, and when trading resumes, is right at its ends.
type Calendar struct {
	days  []Day
	index map[string]int
	// Published are the years the exchange has published.
	Published []int
}

// margin is more than the longest closure and the month before a deadline.
const margin = 45

func isWeekend(at time.Time) bool {
	return at.Weekday() == time.Saturday || at.Weekday() == time.Sunday
}

// Load reads the days from..to.
func Load(ctx context.Context, s *store.Store, from, to time.Time) (*Calendar, error) {
	first, last := from.AddDate(0, 0, -margin), to.AddDate(0, 0, margin)
	c := &Calendar{index: map[string]int{}, Published: []int{}}
	rows, err := s.DB.Query(ctx, `SELECT DISTINCT extract(year FROM date)::int FROM market_closures WHERE source='twse-schedule' ORDER BY 1`)
	if err != nil {
		return nil, err
	}
	if c.Published, err = pgx.CollectRows(rows, pgx.RowTo[int]); err != nil {
		return nil, err
	}
	for at := first; !at.After(last); at = at.AddDate(0, 0, 1) {
		d := Day{Date: at.Format(time.DateOnly)}
		if slices.Contains(c.Published, at.Year()) {
			open := !isWeekend(at)
			d.Open = &open
		}
		if isWeekend(at) {
			open := false
			d.Open, d.Kind = &open, KindWeekend
		}
		c.index[d.Date] = len(c.days)
		c.days = append(c.days, d)
	}
	rows, err = s.DB.Query(ctx, `SELECT date::text,kind,state,name,note,url,announced_at FROM market_closures WHERE date BETWEEN $1 AND $2`, first.Format(time.DateOnly), last.Format(time.DateOnly))
	if err != nil {
		return nil, err
	}
	var date, kind, state, name, note, url string
	var at *time.Time
	_, err = pgx.ForEachRow(rows, []any{&date, &kind, &state, &name, &note, &url, &at}, func() error {
		d := &c.days[c.index[date]]
		open := kind == KindOpen || state == "expected"
		d.Open, d.Kind, d.Name, d.Note, d.URL, d.AnnouncedAt, d.Expected = &open, kind, name, note, url, at, state == "expected"
		return nil
	})
	return c, err
}

// Day is a day of the stretch.
func (c *Calendar) Day(date string) (Day, bool) {
	i, ok := c.index[date]
	if !ok {
		return Day{}, false
	}
	return c.days[i], true
}

// Days are the days from..to.
func (c *Calendar) Days(from, to string) []Day {
	a, ok := c.index[from]
	b, also := c.index[to]
	if !ok || !also || b < a {
		return []Day{}
	}
	return c.days[a : b+1]
}

// next is the first day from date on that is wanted; "" past what is known.
func (c *Calendar) next(date string, wanted func(Day) bool) string {
	i, ok := c.index[date]
	if !ok {
		return ""
	}
	for ; i < len(c.days); i++ {
		if c.days[i].Open == nil {
			return ""
		}
		if wanted(c.days[i]) {
			return c.days[i].Date
		}
	}
	return ""
}

// Trades is the first trading day from date on.
func (c *Calendar) Trades(date string) string {
	return c.next(date, func(d Day) bool { return !d.closed() })
}

// works is the first day from date on that offices work: a day of settlement
// alone is one, and so is one 臺北市 stopped work on, which puts no deadline off.
func (c *Calendar) works(date string) string {
	return c.next(date, func(d Day) bool {
		return !d.closed() || d.Kind == KindSettlement || d.Kind == KindDisaster
	})
}

func (c *Calendar) add(date string, e Event) {
	if i, ok := c.index[date]; ok {
		c.days[i].Events = append(c.days[i].Events, e)
	}
}

// addMoved puts e on the day to takes date to, saying so when it is another.
func (c *Calendar) addMoved(date string, e Event, to func(string) string) {
	day := to(date)
	if day == "" {
		return
	}
	if day != date {
		e.MovedFrom = date
	}
	c.add(day, e)
}

// AddMarket adds what falls on the days for everyone: the futures' last
// trading day and the companies' deadlines.
func (c *Calendar) AddMarket(ctx context.Context, s *store.Store) error {
	if len(c.days) == 0 {
		return nil
	}
	settled := map[string]string{}
	rows, err := s.DB.Query(ctx, `SELECT month,expires_on::text FROM market_contracts WHERE product='TX' AND expires_on IS NOT NULL`)
	if err != nil {
		return err
	}
	var month, day string
	if _, err = pgx.ForEachRow(rows, []any{&month, &day}, func() error { settled[month] = day; return nil }); err != nil {
		return err
	}
	open := marketdata.Calendar{}
	for _, d := range c.days {
		if d.Open != nil {
			open[d.Date] = *d.Open
		}
	}
	first, _ := time.Parse(time.DateOnly, c.days[0].Date)
	last, _ := time.Parse(time.DateOnly, c.days[len(c.days)-1].Date)
	for at := time.Date(first.Year(), first.Month(), 1, 0, 0, 0, 0, time.UTC); !at.After(last); at = at.AddDate(0, 1, 0) {
		month := at.Format("200601")
		third := at.AddDate(0, 0, (int(time.Wednesday)-int(at.Weekday())+7)%7+14).Format(time.DateOnly)
		day, known := settled[month]
		if d, ok := c.Day(third); !known && ok && d.Open != nil {
			if on := marketdata.Expiry(month, open); !on.IsZero() {
				day = on.Format(time.DateOnly)
			}
		}
		if day != "" {
			e := Event{Kind: EventExpiry, Title: "期貨結算日", Note: fmt.Sprintf("臺指期與股票期貨 %d 月契約最後交易日", at.Month())}
			if day != third {
				e.MovedFrom = third
			}
			c.add(day, e)
		}
		index := at.Year()*12 + int(at.Month()) - 1
		c.addMoved(valuation.RevenueDeadline(index-1), Event{Kind: EventRevenue, Title: fmt.Sprintf("%d 月營收公布截止", (int(at.Month())+10)%12+1), Note: "上市櫃公司每月 10 日前公布上個月營收"}, c.works)
		c.addReports(at)
	}
	for i := range c.days {
		slices.SortStableFunc(c.days[i].Events, func(a, b Event) int { return strings.Compare(a.Kind, b.Kind) })
	}
	return nil
}

// addReports adds the deadlines of the reports due in at's month. A year's of
// the largest companies and the financial ones is due in the middle of March,
// from the year 2022's on.
func (c *Calendar) addReports(at time.Time) {
	year := at.Year()
	report := func(date, title, note string) {
		if date != "" && date[:7] == at.Format("2006-01") {
			c.addMoved(date, Event{Kind: EventReport, Title: title, Note: note}, c.works)
		}
	}
	if year >= 2023 {
		report(fmt.Sprintf("%d-03-15", year), fmt.Sprintf("%d 年報截止（大型公司與金融業）", year-1), "實收資本額 100 億元以上的公司與金融保險業")
	}
	report(valuation.FilingDeadline(fmt.Sprintf("%d-12-31", year-1), false), fmt.Sprintf("%d 年報截止", year-1), "其他上市櫃公司")
	for _, q := range []struct{ end, name string }{{"03-31", "第一季"}, {"06-30", "第二季"}, {"09-30", "第三季"}} {
		end := fmt.Sprintf("%d-%s", year, q.end)
		report(valuation.FilingDeadline(end, false), q.name+"財報截止", "一般公司（不含金融業）")
		report(valuation.FilingDeadline(end, true), q.name+"財報截止（金融業）", "金控、銀行、保險等金融業")
	}
}

// AddWatched adds the ex-dates and the investor conferences of the stocks a
// member watches.
func (c *Calendar) AddWatched(ctx context.Context, s *store.Store, user int64) error {
	if len(c.days) == 0 {
		return nil
	}
	first, last := c.days[0].Date, c.days[len(c.days)-1].Date
	// A company may go ex-dividend several times in a year. A day it put off
	// is announced again for another within two weeks: the later word stands.
	// An exchange's list says the same of the days just ahead, and has the
	// funds the announcements miss.
	rows, err := s.DB.Query(ctx, `WITH mine AS (
  SELECT symbol FROM watchlists WHERE user_id=$1 UNION SELECT symbol FROM watchlist_group_members WHERE user_id=$1
), said AS (
  SELECT r.symbol,x.day,x.kind,x.amount,r.payload->>'year' AS year,COALESCE(r.payload->>'AnnouncementDate','')||COALESCE(r.payload->>'AnnouncementTime','') AS announced
  FROM mine m JOIN dataset_records r ON r.symbol=m.symbol AND r.dataset='TaiwanStockDividend'
  CROSS JOIN LATERAL (VALUES
    ('息',r.payload->>'CashExDividendTradingDate',COALESCE((r.payload->>'CashEarningsDistribution')::float8,0)+COALESCE((r.payload->>'CashStatutorySurplus')::float8,0)),
    ('權',r.payload->>'StockExDividendTradingDate',COALESCE((r.payload->>'StockEarningsDistribution')::float8,0)+COALESCE((r.payload->>'StockStatutorySurplus')::float8,0))) x(kind,day,amount)
  WHERE x.day BETWEEN $2::text AND $3::text
), policies AS (
  SELECT a.symbol,a.day,a.kind,a.amount FROM said a WHERE a.announced='' OR NOT EXISTS(
    SELECT 1 FROM said b WHERE b.symbol=a.symbol AND b.kind=a.kind AND b.year=a.year AND b.day<>a.day AND b.announced>a.announced AND abs(b.day::date-a.day::date)<=14)
), listed AS (
  SELECT f.symbol,f.date::text AS day,x.kind,x.amount FROM mine m JOIN dividend_forecasts f ON f.symbol=m.symbol
  CROSS JOIN LATERAL (VALUES ('息',f.cash::float8),('權',f.stock::float8)) x(kind,amount) WHERE position(x.kind IN f.kind)>0
)
SELECT a.symbol,COALESCE(i.name,''),a.day,a.kind,max(a.amount) FROM (SELECT * FROM policies UNION ALL SELECT * FROM listed) a LEFT JOIN instruments i ON i.symbol=a.symbol
WHERE a.day BETWEEN $2::text AND $3::text GROUP BY 1,2,3,4 ORDER BY a.day,a.symbol,a.kind`, user, first, last)
	if err != nil {
		return err
	}
	var symbol, name, day, kind string
	var amount *float64
	if _, err = pgx.ForEachRow(rows, []any{&symbol, &name, &day, &kind, &amount}, func() error {
		e := Event{Kind: EventDividend, Title: "除" + kind, Symbol: symbol, Name: name}
		if amount != nil && *amount > 0 {
			e.Note = map[string]string{"息": "現金股利", "權": "股票股利"}[kind] + " " + plain(*amount) + " 元"
		}
		c.addMoved(day, e, c.Trades)
		return nil
	}); err != nil {
		return err
	}
	rows, err = s.DB.Query(ctx, `SELECT DISTINCT r.symbol,COALESCE(i.name,r.payload->>'name',''),r.date::text,COALESCE(r.payload->>'time',''),COALESCE(r.payload->>'place','')
FROM (SELECT symbol FROM watchlists WHERE user_id=$1 UNION SELECT symbol FROM watchlist_group_members WHERE user_id=$1) m
JOIN dataset_records r ON r.symbol=m.symbol AND r.dataset='MOPSInvestorConference' AND r.date BETWEEN $2::date AND $3::date LEFT JOIN instruments i ON i.symbol=r.symbol ORDER BY 3,4,1`, user, first, last)
	if err != nil {
		return err
	}
	var clock, place string
	_, err = pgx.ForEachRow(rows, []any{&symbol, &name, &day, &clock, &place}, func() error {
		c.add(day, Event{Kind: EventConference, Title: "法說會", Symbol: symbol, Name: name, Note: strings.TrimSpace(clock + " " + place)})
		return nil
	})
	return err
}

// plain writes an amount without the zeros at its end.
func plain(v float64) string {
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.6f", v), "0"), ".")
}

// Closed is a run of days without trading, with a weekday among them.
type Closed struct {
	// From is its first weekday; To the last day before trading resumes on
	// Reopens, "" when that is not known yet.
	From    string   `json:"from"`
	To      string   `json:"to"`
	Reopens string   `json:"reopens"`
	Names   []string `json:"names"`
	// Disaster: a typhoon's day is among them.
	Disaster bool `json:"disaster,omitempty"`
	Expected bool `json:"expected,omitempty"`
	// Text says it in a sentence.
	Text string `json:"text"`
}

// Closed is the run of closed days date is in, nil when date is a trading day
// or an ordinary weekend.
func (c *Calendar) Closed(date string) *Closed {
	if run, ok := c.closedFrom(date); ok {
		return &run
	}
	return nil
}

func (c *Calendar) closedFrom(date string) (Closed, bool) {
	i, ok := c.index[date]
	if !ok {
		return Closed{}, false
	}
	shut := func(d Day) bool { return d.closed() || d.Expected }
	for i > 0 && shut(c.days[i-1]) {
		i--
	}
	run, expected := Closed{Names: []string{}}, ""
	for ; i < len(c.days) && shut(c.days[i]); i++ {
		d := c.days[i]
		run.To = d.Date
		at, _ := time.Parse(time.DateOnly, d.Date)
		if isWeekend(at) {
			continue
		}
		if run.From == "" {
			run.From = d.Date
		}
		run.Disaster = run.Disaster || d.Kind == KindDisaster
		if d.Expected && !run.Expected {
			run.Expected, expected = true, d.Date
		}
		if name := ShortName(d); !slices.Contains(run.Names, name) {
			run.Names = append(run.Names, name)
		}
	}
	if run.From == "" {
		return Closed{}, false
	}
	if i < len(c.days) && c.days[i].Open != nil {
		run.Reopens = c.days[i].Date
	}
	if run.Text = run.say(); run.Expected {
		d, _ := c.Day(expected)
		run.Text = ShortDate(expected) + "預計因" + ShortName(d) + "休市，等證交所公告"
	}
	return run, true
}

// ShortName is what people call a day the schedule names in full.
func ShortName(d Day) string {
	switch {
	case d.Kind == KindSettlement, d.Kind == KindNewYear:
		return "春節"
	case d.Kind == KindDisaster:
		if d.Name == unnamed {
			return "天然災害"
		}
		return d.Name
	}
	name, _, _ := strings.Cut(d.Name, "（")
	for _, w := range [][2]string{{"開國紀念日", "元旦"}, {"兒童節", "清明連假"}, {"民族掃墓節", "清明連假"}, {"教師節", "教師節"}, {"光復", "光復節"}} {
		if strings.Contains(name, w[0]) {
			return w[1]
		}
	}
	return name
}

// ShortDate writes a date as 1/4（一）.
func ShortDate(date string) string {
	at, err := time.Parse(time.DateOnly, date)
	if err != nil {
		return date
	}
	return fmt.Sprintf("%d/%d（%s）", at.Month(), at.Day(), string([]rune("日一二三四五六")[at.Weekday()]))
}

func (r Closed) say() string {
	at, _ := time.Parse(time.DateOnly, r.From)
	last := r.To
	// 「1/1（五）元旦休市」 rather than 1/1 to 1/3: the weekend goes without
	// saying, unless closed weekdays follow it.
	for t, _ := time.Parse(time.DateOnly, last); isWeekend(t) && t.After(at); t = t.AddDate(0, 0, -1) {
		last = t.AddDate(0, 0, -1).Format(time.DateOnly)
	}
	text := ShortDate(r.From)
	if last != r.From {
		text += "～" + ShortDate(last)
	}
	text += strings.Join(r.Names, "、") + "休市"
	if r.Reopens != "" {
		text += "，" + ShortDate(r.Reopens) + "開盤"
	}
	return text
}

// Summary is where the calendar stands on a day.
type Summary struct {
	Date  string `json:"date"`
	Today Day    `json:"today"`
	// Now is the closure today is in; Next the one after today.
	Now  *Closed `json:"now,omitempty"`
	Next *Closed `json:"next,omitempty"`
	Text string  `json:"text"`
}

// Summary says how today is and when the market next closes. On a day it
// trades, what is said of tomorrow's typhoon is what comes next.
func (c *Calendar) Summary(today string) Summary {
	out := Summary{Date: today}
	i, ok := c.index[today]
	if !ok {
		return out
	}
	out.Today = c.days[i]
	from := i + 1
	// On the weekend before a holiday's Monday the closure is still to come.
	if run, ok := c.closedFrom(today); ok && run.From <= today {
		out.Now = &run
		for from < len(c.days) && c.days[from].Date <= run.To {
			from++
		}
	}
	for ; from < len(c.days) && c.days[from].Open != nil; from++ {
		at, _ := time.Parse(time.DateOnly, c.days[from].Date)
		if isWeekend(at) || !c.days[from].closed() && !c.days[from].Expected {
			continue
		}
		if run, ok := c.closedFrom(c.days[from].Date); ok {
			out.Next = &run
		}
		break
	}
	switch {
	case out.Now != nil && out.Now.Expected:
		out.Text = out.Now.Text
	case out.Now != nil:
		out.Text = "今天休市：" + out.Now.Text
	case out.Today.Open == nil:
		out.Text = "證交所還沒公布今年的休市日"
	case !*out.Today.Open:
		out.Text = "今天是週末，不開盤"
		if day := c.Trades(today); day != "" {
			out.Text += "，" + ShortDate(day) + "開盤"
		}
	default:
		out.Text = "今天正常交易"
	}
	return out
}

// Updated is when each kind of source was last read: the exchange's schedule
// of the year and its notices, 臺北市's word, and the lists of ex-dates.
func Updated(ctx context.Context, s *store.Store) (map[string]*time.Time, error) {
	out := map[string]*time.Time{}
	rows, err := s.DB.Query(ctx, `SELECT CASE WHEN id=$1 THEN 'schedule' WHEN id=$2 THEN 'news' WHEN id=$3 THEN 'work' ELSE 'dividends' END,min(updated_at)
 FROM market_collector_status WHERE id=ANY(ARRAY[$1,$2,$3,$4,$5]) GROUP BY 1`,
		statusID(store.TaipeiNow().Format("2006")), statusID("news"), statusID("work"), statusID("twse-dividends"), statusID("tpex-dividends"))
	if err != nil {
		return nil, err
	}
	var name string
	var at time.Time
	_, err = pgx.ForEachRow(rows, []any{&name, &at}, func() error { t := at; out[name] = &t; return nil })
	return out, err
}
