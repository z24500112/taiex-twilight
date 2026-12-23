// Package industryflow adds up, industry by industry, what the listed and OTC
// stocks traded on each day (資金流向, user 2026-12-24). The worker keeps
// industry_flow_days (Sync); the page plays them.
package industryflow

import (
	"context"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"twstock/internal/industry"
	"twstock/internal/store"
)

// First is the first day with the institutions' figures of both exchanges.
const First = "2021-08-02"

// Version names how a day is computed; another computes every day again.
const Version = "industry-flow-v1"

const (
	// recentDays are looked at every time: their figures arrive through the
	// evening, or are corrected.
	recentDays = 10
	// agedDays of the others are looked at as well, the longest unchecked
	// first, for what was filled in since.
	agedDays = 20
)

type querier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

func arrays(names map[string]string) (symbols, industries []string) {
	for symbol := range names {
		symbols = append(symbols, symbol)
	}
	slices.Sort(symbols)
	for _, symbol := range symbols {
		industries = append(industries, names[symbol])
	}
	return symbols, industries
}

// marks describes what each of days is computed from.
func marks(ctx context.Context, q querier, days []string, classes string) (map[string]string, error) {
	rows, err := q.Query(ctx, `SELECT p.date::text,concat_ws('|',$2::text,$3::text,count(*),max(p.revision),count(n.symbol),COALESCE(max(n.revision),0),count(b.symbol),COALESCE(max(b.revision),0))
 FROM prices p LEFT JOIN institutional n ON n.symbol=p.symbol AND n.date=p.date LEFT JOIN broker_daily b ON b.symbol=p.symbol AND b.date=p.date
 WHERE p.date=ANY($1::date[]) AND p.market IN ('twse','tpex') GROUP BY p.date`, days, Version, classes)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	var day, mark string
	_, err = pgx.ForEachRow(rows, []any{&day, &mark}, func() error { out[day] = mark; return nil })
	return out, err
}

// Refresh computes a day again.
func Refresh(ctx context.Context, s *store.Store, day, mark string, names map[string]string) error {
	symbols, industries := arrays(names)
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM industry_flow_days WHERE date=$1::date`, day); err != nil {
			return err
		}
		// A day whose institutions or brokers cover less than half of its
		// stocks has none of them yet.
		if _, err := tx.Exec(ctx, `WITH named AS (SELECT * FROM unnest($2::text[],$3::text[]) x(symbol,industry)), traded AS (
 SELECT COALESCE(x.industry,NULLIF(i.industry,''),'未分類') AS industry,p.amount::float8 AS amount,(p.amount/p.volume)::float8 AS price,p.change::float8 AS change,
  CASE WHEN p.close-p.change>0 THEN COALESCE(h.issued,0)*(p.close-p.change)::float8 ELSE 0 END AS cap,CASE WHEN p.close-p.change>0 THEN COALESCE(h.issued,0)*p.change::float8 ELSE 0 END AS cap_change,
  n.symbol AS n,n.foreign_buy-n.foreign_sell AS foreign_net,n.trust_buy-n.trust_sell AS trust_net,n.dealer_buy-n.dealer_sell AS dealer_net,b.symbol AS b,b.top_buy-b.top_sell AS broker_net
 FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind='stock' LEFT JOIN named x ON x.symbol=p.symbol
 LEFT JOIN LATERAL (SELECT issued FROM shares WHERE symbol=p.symbol AND date<=p.date ORDER BY date DESC LIMIT 1) h ON true
 LEFT JOIN institutional n ON n.symbol=p.symbol AND n.date=p.date LEFT JOIN broker_daily b ON b.symbol=p.symbol AND b.date=p.date
 WHERE p.date=$1::date AND p.market IN ('twse','tpex') AND p.volume>0 AND p.close>0
), known AS (SELECT count(n)*2>=count(*) AS n,count(b)*2>=count(*) AS b FROM traded)
INSERT INTO industry_flow_days(date,industry,stocks,up,down,amount,cap,cap_change,foreign_net,trust_net,dealer_net,broker_net)
SELECT $1::date,t.industry,count(*),count(*) FILTER (WHERE t.change>0),count(*) FILTER (WHERE t.change<0),sum(t.amount),sum(t.cap),sum(t.cap_change),
 CASE WHEN k.n THEN COALESCE(sum(t.foreign_net*t.price),0) END,CASE WHEN k.n THEN COALESCE(sum(t.trust_net*t.price),0) END,CASE WHEN k.n THEN COALESCE(sum(t.dealer_net*t.price),0) END,CASE WHEN k.b THEN COALESCE(sum(t.broker_net*t.price),0) END
FROM traded t CROSS JOIN known k GROUP BY t.industry,k.n,k.b`, day, symbols, industries); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO industry_flow_marks(date,signature) VALUES($1::date,$2) ON CONFLICT(date) DO UPDATE SET signature=excluded.signature,computed_at=now(),checked_at=now()`, day, mark)
		return err
	})
}

var classes industry.Cache

// Sync keeps the days current, for at most budget: the latest ones and a few
// older whose figures changed, then the ones never computed, or computed for
// another classification, newest first.
func Sync(ctx context.Context, s *store.Store, today string, budget time.Duration) error {
	deadline := time.Now().Add(budget)
	names, err := classes.Names(ctx, s)
	if err != nil {
		return err
	}
	return sync(ctx, s, today, deadline, names)
}

// SyncNow is Sync with the classification as it is this moment.
func SyncNow(ctx context.Context, s *store.Store, today string, budget time.Duration) error {
	names, err := industry.Load(ctx, s)
	if err != nil {
		return err
	}
	return sync(ctx, s, today, time.Now().Add(budget), names)
}

func sync(ctx context.Context, s *store.Store, today string, deadline time.Time, names map[string]string) error {
	class := industry.Signature(names)
	list := func(query string, args ...any) ([]string, error) {
		rows, err := s.DB.Query(ctx, query, args...)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, pgx.RowTo[string])
	}
	days, err := list(`SELECT date::text FROM (SELECT date FROM calendar WHERE market='all' AND is_open AND date BETWEEN $1::date AND $2::date ORDER BY date DESC LIMIT $3) r
 UNION SELECT date::text FROM (SELECT date FROM industry_flow_marks ORDER BY checked_at,date LIMIT $4) a`, First, today, recentDays, agedDays)
	if err != nil {
		return err
	}
	now, err := marks(ctx, s.DB, days, class)
	if err != nil {
		return err
	}
	rows, err := s.DB.Query(ctx, `SELECT date::text,signature FROM industry_flow_marks WHERE date=ANY($1::date[])`, days)
	if err != nil {
		return err
	}
	stored := map[string]string{}
	var day, mark string
	if _, err = pgx.ForEachRow(rows, []any{&day, &mark}, func() error { stored[day] = mark; return nil }); err != nil {
		return err
	}
	same := []string{}
	slices.Sort(days)
	slices.Reverse(days)
	for _, day := range days {
		if now[day] == "" || now[day] == stored[day] {
			same = append(same, day)
			continue
		}
		if err = Refresh(ctx, s, day, now[day], names); err != nil {
			return fmt.Errorf("%s: %w", day, err)
		}
	}
	if _, err = s.DB.Exec(ctx, `UPDATE industry_flow_marks SET checked_at=now() WHERE date=ANY($1::date[])`, same); err != nil {
		return err
	}
	for time.Now().Before(deadline) {
		if days, err = list(`SELECT c.date::text FROM calendar c WHERE c.market='all' AND c.is_open AND c.date BETWEEN $1::date AND $2::date
 AND NOT EXISTS(SELECT 1 FROM industry_flow_marks m WHERE m.date=c.date AND starts_with(m.signature,$3)) AND EXISTS(SELECT 1 FROM prices p WHERE p.date=c.date AND p.market IN ('twse','tpex')) ORDER BY c.date DESC LIMIT 20`,
			First, today, Version+"|"+class+"|"); err != nil || len(days) == 0 {
			return err
		}
		if now, err = marks(ctx, s.DB, days, class); err != nil {
			return err
		}
		for _, day := range days {
			if !time.Now().Before(deadline) {
				return nil
			}
			if err = Refresh(ctx, s, day, now[day], names); err != nil {
				return fmt.Errorf("%s: %w", day, err)
			}
		}
	}
	return nil
}

// Values are an industry's figures of a frame: what it traded (million NT
// dollars), its move (%), the net buying of the foreign investors, the
// trusts, the dealers and the top fifteen brokers (million), and how many of
// its stocks rose, fell and traded.
type Values [9]*float64

// Frame is a day, or a month, of every industry, in the order of Industries;
// nil for one with nothing traded.
type Frame struct {
	Date string `json:"date"`
	// Days are how many a month has.
	Days   int       `json:"days,omitempty"`
	Values []*Values `json:"values"`
}

type Flow struct {
	Unit       string   `json:"unit"`
	Industries []string `json:"industries"`
	Frames     []Frame  `json:"frames"`
}

func round(v *float64, scale, digits float64) *float64 {
	if v == nil {
		return nil
	}
	p := math.Pow(10, digits)
	r := math.Round(*v/scale*p) / p
	if r == 0 {
		r = 0 // never -0
	}
	return &r
}

// Read is the latest frames by day or by month, the oldest first.
func Read(ctx context.Context, q querier, unit string, limit int) (Flow, error) {
	out := Flow{Unit: unit, Industries: []string{}, Frames: []Frame{}}
	query := `SELECT date::text,1,industry,amount,CASE WHEN cap>0 THEN cap_change/cap*100 END,foreign_net,trust_net,dealer_net,broker_net,up::float8,down::float8,stocks::float8
 FROM industry_flow_days WHERE date>=(SELECT COALESCE(min(date),'infinity') FROM (SELECT date FROM industry_flow_marks ORDER BY date DESC LIMIT $1) d) ORDER BY 1`
	if unit == "month" {
		query = `SELECT to_char(date,'YYYY-MM'),count(*) OVER (PARTITION BY to_char(date,'YYYY-MM'),industry)::int,industry,amount,CASE WHEN cap>0 THEN cap_change/cap*100 END,foreign_net,trust_net,dealer_net,broker_net,up::float8,down::float8,stocks::float8
 FROM industry_flow_days WHERE to_char(date,'YYYY-MM')>=COALESCE((SELECT min(m) FROM (SELECT DISTINCT to_char(date,'YYYY-MM') AS m FROM industry_flow_marks ORDER BY 1 DESC LIMIT $1) d),'9999')`
		// A month adds its days up; its move is the days' one after another.
		query = `SELECT m,max(days),industry,sum(amount),(exp(sum(ln(greatest(1+COALESCE(move,0)/100,0.01))))-1)*100,sum(f),sum(t),sum(d),sum(b),avg(up),avg(down),avg(stocks) FROM (` + query + `) x(m,days,industry,amount,move,f,t,d,b,up,down,stocks) GROUP BY m,industry ORDER BY m`
	}
	rows, err := q.Query(ctx, query, limit)
	if err != nil {
		return out, err
	}
	byDay := map[string]map[string]*Values{}
	days := map[string]int{}
	size := map[string]float64{}
	var date, name string
	var n int
	var v Values
	if _, err = pgx.ForEachRow(rows, []any{&date, &n, &name, &v[0], &v[1], &v[2], &v[3], &v[4], &v[5], &v[6], &v[7], &v[8]}, func() error {
		if byDay[date] == nil {
			byDay[date] = map[string]*Values{}
			out.Frames = append(out.Frames, Frame{Date: date})
		}
		days[date] = max(days[date], n)
		if v[0] != nil {
			size[name] += *v[0]
		}
		byDay[date][name] = pack(v)
		return nil
	}); err != nil {
		return out, err
	}
	for name := range size {
		out.Industries = append(out.Industries, name)
	}
	slices.SortFunc(out.Industries, func(a, b string) int {
		if size[a] != size[b] {
			if size[a] > size[b] {
				return -1
			}
			return 1
		}
		return strings.Compare(a, b)
	})
	for i := range out.Frames {
		f := &out.Frames[i]
		if unit == "month" {
			f.Days = days[f.Date]
		}
		f.Values = make([]*Values, len(out.Industries))
		for k, name := range out.Industries {
			f.Values[k] = byDay[f.Date][name]
		}
	}
	return out, nil
}

// pack puts the figures in the units Values has.
func pack(v Values) *Values {
	return &Values{round(v[0], 1e6, 0), round(v[1], 1, 3), round(v[2], 1e6, 0), round(v[3], 1e6, 0), round(v[4], 1e6, 0), round(v[5], 1e6, 0), round(v[6], 1, 0), round(v[7], 1, 0), round(v[8], 1, 0)}
}

// Today is the day's figures by industry: the ones computed once the official
// prices are in, and until then the live quotes', without the institutions
// and the brokers. nil before anything has traded.
type Today struct {
	Date   string             `json:"date"`
	Live   bool               `json:"live"`
	Time   *time.Time         `json:"time"`
	Values map[string]*Values `json:"values"`
}

func ReadToday(ctx context.Context, q querier, today string, names map[string]string) (*Today, error) {
	out := &Today{Date: today, Values: map[string]*Values{}}
	var name string
	var v Values
	scan := func(rows pgx.Rows, err error) error {
		if err != nil {
			return err
		}
		_, err = pgx.ForEachRow(rows, []any{&name, &v[0], &v[1], &v[2], &v[3], &v[4], &v[5], &v[6], &v[7], &v[8]}, func() error { out.Values[name] = pack(v); return nil })
		return err
	}
	if err := scan(q.Query(ctx, `SELECT industry,amount,CASE WHEN cap>0 THEN cap_change/cap*100 END,foreign_net,trust_net,dealer_net,broker_net,up::float8,down::float8,stocks::float8 FROM industry_flow_days WHERE date=$1::date`, today)); err != nil {
		return nil, err
	}
	if len(out.Values) > 0 {
		return out, nil
	}
	symbols, industries := arrays(names)
	if err := q.QueryRow(ctx, `SELECT max(source_time) FROM realtime_quotes WHERE trading_date=$1::date AND (source_time AT TIME ZONE 'Asia/Taipei')::date=$1::date AND (payload->>'total_amount')::numeric>0`, today).Scan(&out.Time); err != nil || out.Time == nil {
		return nil, err
	}
	out.Live = true
	err := scan(q.Query(ctx, `WITH named AS (SELECT * FROM unnest($2::text[],$3::text[]) x(symbol,industry)), traded AS (
 SELECT COALESCE(x.industry,NULLIF(i.industry,''),'未分類') AS industry,(q.payload->>'total_amount')::float8 AS amount,(q.payload->>'change')::float8 AS change,(q.payload->>'close')::float8-(q.payload->>'change')::float8 AS before,COALESCE(h.issued,0) AS issued
 FROM realtime_quotes q JOIN instruments i ON i.symbol=q.symbol AND i.kind='stock' AND i.market IN ('twse','tpex') LEFT JOIN named x ON x.symbol=q.symbol
 LEFT JOIN LATERAL (SELECT issued FROM shares WHERE symbol=q.symbol AND date<=q.trading_date ORDER BY date DESC LIMIT 1) h ON true
 WHERE q.trading_date=$1::date AND (q.source_time AT TIME ZONE 'Asia/Taipei')::date=$1::date AND (q.payload->>'total_amount')::float8>0
) SELECT industry,sum(amount),CASE WHEN sum(issued*before) FILTER (WHERE before>0)>0 THEN sum(issued*change) FILTER (WHERE before>0)/sum(issued*before) FILTER (WHERE before>0)*100 END,NULL::float8,NULL::float8,NULL::float8,NULL::float8,
  count(*) FILTER (WHERE change>0)::float8,count(*) FILTER (WHERE change<0)::float8,count(*)::float8 FROM traded GROUP BY industry`, today, symbols, industries))
	return out, err
}

// Stock is what one stock did over a span of days beside the days before.
type Stock struct {
	Symbol string `json:"symbol"`
	Name   string `json:"name"`
	Market string `json:"market"`
	// Amount and Base are what it traded a day, million NT dollars: over the
	// span and over the baseline's days before it.
	Amount  *float64 `json:"amount"`
	Base    *float64 `json:"base"`
	Close   *float64 `json:"close"`
	Move    *float64 `json:"move"`
	Foreign *float64 `json:"foreign"`
	Trust   *float64 `json:"trust"`
	Dealer  *float64 `json:"dealer"`
	Broker  *float64 `json:"broker"`
}

// Stocks are an industry's from..to, the ones that made the most of its
// change first: how far each day's trading is from the before days' before.
func Stocks(ctx context.Context, q querier, names map[string]string, name, from, to string, before int) ([]Stock, error) {
	symbols, industries := arrays(names)
	rows, err := q.Query(ctx, `WITH named AS (SELECT * FROM unnest($1::text[],$2::text[]) x(symbol,industry)), member AS (
 SELECT i.symbol,i.name,i.market FROM instruments i LEFT JOIN named x ON x.symbol=i.symbol WHERE i.kind='stock' AND COALESCE(x.industry,NULLIF(i.industry,''),'未分類')=$3
), span AS (SELECT count(*) AS n FROM industry_flow_marks WHERE date BETWEEN $4::date AND $5::date), base AS (SELECT min(date) AS first,count(*) AS n FROM (SELECT date FROM industry_flow_marks WHERE date<$4::date ORDER BY date DESC LIMIT $6) b)
SELECT m.symbol,m.name,m.market,d.amount/span.n,CASE WHEN base.n>0 THEN COALESCE(d.base,0)/base.n END,d.close,d.move,d.f,d.t,d.d,d.b FROM member m CROSS JOIN span CROSS JOIN base JOIN LATERAL (
 SELECT sum(p.amount) FILTER (WHERE p.date>=$4::date)::float8 AS amount,sum(p.amount) FILTER (WHERE p.date<$4::date)::float8 AS base,
  (array_agg(p.close::float8 ORDER BY p.date DESC))[1] AS close,(exp(sum(ln(p.close/(p.close-p.change))) FILTER (WHERE p.date>=$4::date AND p.close-p.change>0))-1)::float8*100 AS move,
  sum((n.foreign_buy-n.foreign_sell)*p.amount/p.volume) FILTER (WHERE p.date>=$4::date)::float8 AS f,sum((n.trust_buy-n.trust_sell)*p.amount/p.volume) FILTER (WHERE p.date>=$4::date)::float8 AS t,
  sum((n.dealer_buy-n.dealer_sell)*p.amount/p.volume) FILTER (WHERE p.date>=$4::date)::float8 AS d,sum((b.top_buy-b.top_sell)*p.amount/p.volume) FILTER (WHERE p.date>=$4::date)::float8 AS b
 FROM prices p LEFT JOIN institutional n ON n.symbol=p.symbol AND n.date=p.date LEFT JOIN broker_daily b ON b.symbol=p.symbol AND b.date=p.date
 WHERE p.symbol=m.symbol AND p.date BETWEEN COALESCE(base.first,$4::date) AND $5::date AND p.volume>0 AND p.close>0) d ON d.amount IS NOT NULL OR d.base IS NOT NULL
 WHERE span.n>0`, symbols, industries, name, from, to, before)
	if err != nil {
		return nil, err
	}
	return order(rows)
}

// LiveStocks are an industry's today, from the live quotes.
func LiveStocks(ctx context.Context, q querier, names map[string]string, name, today string, before int) ([]Stock, error) {
	symbols, industries := arrays(names)
	rows, err := q.Query(ctx, `WITH named AS (SELECT * FROM unnest($1::text[],$2::text[]) x(symbol,industry)), base AS (SELECT min(date) AS first,count(*) AS n FROM (SELECT date FROM industry_flow_marks WHERE date<$4::date ORDER BY date DESC LIMIT $5) b)
SELECT i.symbol,i.name,i.market,(q.payload->>'total_amount')::float8,CASE WHEN base.n>0 THEN COALESCE(d.base,0)/base.n END,(q.payload->>'close')::float8,(q.payload->>'change_rate')::float8,NULL::float8,NULL::float8,NULL::float8,NULL::float8
 FROM realtime_quotes q JOIN instruments i ON i.symbol=q.symbol AND i.kind='stock' AND i.market IN ('twse','tpex') LEFT JOIN named x ON x.symbol=i.symbol CROSS JOIN base
 LEFT JOIN LATERAL (SELECT sum(amount)::float8 AS base FROM prices p WHERE p.symbol=i.symbol AND p.date>=base.first AND p.date<$4::date) d ON true
 WHERE q.trading_date=$4::date AND COALESCE(x.industry,NULLIF(i.industry,''),'未分類')=$3 AND (q.payload->>'total_amount')::float8>0`, symbols, industries, name, today, before)
	if err != nil {
		return nil, err
	}
	return order(rows)
}

func order(rows pgx.Rows) ([]Stock, error) {
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Stock, error) {
		var s Stock
		err := row.Scan(&s.Symbol, &s.Name, &s.Market, &s.Amount, &s.Base, &s.Close, &s.Move, &s.Foreign, &s.Trust, &s.Dealer, &s.Broker)
		for _, v := range []**float64{&s.Amount, &s.Base, &s.Foreign, &s.Trust, &s.Dealer, &s.Broker} {
			*v = round(*v, 1e6, 1)
		}
		s.Move = round(s.Move, 1, 2)
		return s, err
	})
	if err != nil {
		return nil, err
	}
	gap := func(s Stock) float64 {
		v := 0.0
		if s.Amount != nil {
			v += *s.Amount
		}
		if s.Base != nil {
			v -= *s.Base
		}
		return math.Abs(v)
	}
	slices.SortFunc(list, func(a, b Stock) int {
		if x, y := gap(a), gap(b); x != y {
			if x > y {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Symbol, b.Symbol)
	})
	return list, nil
}
