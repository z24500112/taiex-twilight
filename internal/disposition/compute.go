package disposition

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

// First is the first day computed: the exchanges' calendar here starts on
// 2021-06-30 and a thirty-day window needs its days.
const First = "2021-08-12"

const Version = "disposition-watch-v2"

// ResetAtDisposition leaves out the counted days up to an announced
// disposition: they made that disposition. Checked against the exchanges'
// own announcements (Check).
var ResetAtDisposition = true

// window is the business days read before a day: the 30-day count and the
// 90-day 第二款 window with the 60-day volume.
const window = 95

// Evidence are the chips around a candidate on day D.
type Evidence struct {
	Percent      float64  `json:"percent"`       // D's cut daily percent
	Three        float64  `json:"three"`         // the last three added
	VolumeRatio  *float64 `json:"volume_ratio"`  // D's volume over the five days before
	LimitClose   string   `json:"limit_close"`   // "up", "down" or ""
	DayTrade     *float64 `json:"day_trade"`     // D's 當沖 share of volume, %
	DayTradeSix  *float64 `json:"day_trade_six"` // the six days', %
	Clause13     bool     `json:"clause13"`      // the next day's 第十三款 (from D's figures)
	MarginChange *float64 `json:"margin_change"` // 融資 balance change, lots
	MarginUse    *float64 `json:"margin_use"`    // %
	ShortMargin  *float64 `json:"short_margin"`  // 券資比 %
	MainNet      *float64 `json:"main_net"`      // the top 15 brokers' net, lots
	InstNet      *float64 `json:"inst_net"`      // foreign investors and trusts, lots
	PE           *float64 `json:"pe"`
	PB           *float64 `json:"pb"`
	Aligned      bool     `json:"aligned"` // the chips lean the way the easiest move goes
}

// Row is one candidate of a day.
type Row struct {
	Symbol, Market, Name string
	Routes               []string
	NeedsFirst, Official bool
	Situation, Level     string
	Thresholds           Thresholds
	Evidence             Evidence
	// What the thresholds were computed from, for a version with other rules;
	// nil when the day has no price.
	input *Input
}

func ptr(v float64) *float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	v = math.Round(v*100) / 100
	return &v
}

func situation(s Status, routes []string) string {
	var parts []string
	for _, r := range routes {
		switch r {
		case RouteFirst3:
			parts = append(parts, fmt.Sprintf("第一款連續%d日", s.FirstRun))
		case RouteRun5:
			parts = append(parts, fmt.Sprintf("連續%d日", s.CountedRun))
		case RouteTen6:
			parts = append(parts, fmt.Sprintf("十日內%d次", s.In10))
		case RouteThirty12:
			parts = append(parts, fmt.Sprintf("三十日內%d次", s.In30))
		}
	}
	return strings.Join(parts, "、")
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// businessDays are the open days up to day, oldest first.
func businessDays(ctx context.Context, q querier, day string, n int) ([]string, error) {
	rows, err := q.Query(ctx, `SELECT date::text FROM calendar WHERE market='all' AND is_open AND date<=$1::date ORDER BY date DESC LIMIT $2`, day, n)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var d string
		if err = rows.Scan(&d); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	sort.Strings(out)
	return out, rows.Err()
}

// records are the stocks' attention days over the business days, and the
// index of the first day after each one's last disposition announcement.
type records struct {
	days  map[string][]Day
	from  map[string]int
	names map[string]string
	mkt   map[string]string
}

// dispositionCondition leaves out the convertible bonds' dispositions that
// follow their stock's.
const dispositionCondition = `condition NOT LIKE '%公司債%'`

func loadRecords(ctx context.Context, q querier, days []string) (*records, error) {
	index := map[string]int{}
	for i, d := range days {
		index[d] = i
	}
	r := &records{days: map[string][]Day{}, from: map[string]int{}, names: map[string]string{}, mkt: map[string]string{}}
	rows, err := q.Query(ctx, `SELECT a.symbol,a.date::text,a.counted,1=ANY(a.clauses),13=ANY(a.clauses),a.name,a.market
 FROM exchange_attention a JOIN instruments i ON i.symbol=a.symbol AND i.kind IN ('stock','etf')
 WHERE a.date BETWEEN $1::date AND $2::date`, days[0], days[len(days)-1])
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var symbol, date, name, market string
		var counted, first, c13 bool
		if err = rows.Scan(&symbol, &date, &counted, &first, &c13, &name, &market); err != nil {
			rows.Close()
			return nil, err
		}
		i, ok := index[date]
		if !ok {
			continue
		}
		if r.days[symbol] == nil {
			r.days[symbol] = make([]Day, len(days))
		}
		d := &r.days[symbol][i]
		d.Counted, d.First, d.Clause13 = d.Counted || counted, d.First || first, d.Clause13 || c13
		r.names[symbol], r.mkt[symbol] = name, market
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	traded, err := tradedDays(ctx, q, r.days, days, index)
	if err != nil {
		return nil, err
	}
	positions := map[string][]int{}
	for symbol, d := range r.days {
		r.days[symbol], positions[symbol] = Compress(d, traded[symbol])
	}
	if !ResetAtDisposition {
		return r, nil
	}
	rows, err = q.Query(ctx, `SELECT symbol,max(announced_on)::text FROM exchange_dispositions
 WHERE announced_on BETWEEN $1::date AND $2::date AND `+dispositionCondition+` GROUP BY symbol`, days[0], days[len(days)-1])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var symbol, date string
		if err = rows.Scan(&symbol, &date); err != nil {
			return nil, err
		}
		if i, ok := index[date]; ok && positions[symbol] != nil {
			r.from[symbol] = positions[symbol][i] + 1
		}
	}
	return r, rows.Err()
}

// tradedDays marks the business days each stock traded on.
func tradedDays(ctx context.Context, q querier, stocks map[string][]Day, days []string, index map[string]int) (map[string][]bool, error) {
	symbols := make([]string, 0, len(stocks))
	out := map[string][]bool{}
	for s := range stocks {
		symbols = append(symbols, s)
		out[s] = make([]bool, len(days))
	}
	rows, err := q.Query(ctx, `SELECT symbol,date::text FROM prices WHERE symbol=ANY($1) AND date BETWEEN $2::date AND $3::date AND volume>0`,
		symbols, days[0], days[len(days)-1])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var symbol, date string
		if err = rows.Scan(&symbol, &date); err != nil {
			return nil, err
		}
		if i, ok := index[date]; ok {
			out[symbol][i] = true
		}
	}
	return out, rows.Err()
}

type series struct {
	closes, changes, volumes, amounts []float64
	last                              string
}

func floatsOrNaN(v *float64) float64 {
	if v == nil {
		return math.NaN()
	}
	return *v
}

// Compute works out a business day's candidates from the figures stored
// for it.
func ComputeDay(ctx context.Context, q querier, day string) ([]Row, error) {
	days, err := businessDays(ctx, q, day, window)
	if err != nil {
		return nil, err
	}
	if len(days) < 31 || days[len(days)-1] != day {
		return nil, nil
	}
	recent := days[len(days)-31:]
	rec, err := loadRecords(ctx, q, recent)
	if err != nil {
		return nil, err
	}
	cands := map[string]*Row{}
	for symbol, d := range rec.days {
		last := len(d) - 1
		if last < 0 {
			continue
		}
		routes, first := Next(d, last, rec.from[symbol])
		if len(routes) == 0 {
			continue
		}
		s := Count(d, last, rec.from[symbol])
		cands[symbol] = &Row{Symbol: symbol, Market: rec.mkt[symbol], Name: rec.names[symbol], Routes: routes, NeedsFirst: first, Situation: situation(s, routes)}
	}
	// The exchanges' own lists of the day.
	rows, err := q.Query(ctx, `SELECT c.symbol,c.market,c.name,c.situation FROM exchange_disposition_candidates c
 JOIN instruments i ON i.symbol=c.symbol AND i.kind IN ('stock','etf') WHERE c.date=$1::date`, day)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var symbol, market, name, text string
		if err = rows.Scan(&symbol, &market, &name, &text); err != nil {
			rows.Close()
			return nil, err
		}
		row := cands[symbol]
		if row == nil {
			row = &Row{Symbol: symbol, Market: market, Name: name}
			cands[symbol] = row
		}
		row.Official, row.Situation = true, text
	}
	rows.Close()
	if err = rows.Err(); err != nil || len(cands) == 0 {
		return nil, err
	}
	symbols := make([]string, 0, len(cands))
	for s := range cands {
		symbols = append(symbols, s)
	}
	sort.Strings(symbols)
	if err = fillThresholds(ctx, q, day, days, symbols, cands); err != nil {
		return nil, err
	}
	out := make([]Row, 0, len(symbols))
	for _, s := range symbols {
		out = append(out, *cands[s])
	}
	return out, nil
}

func fillThresholds(ctx context.Context, q querier, day string, days []string, symbols []string, cands map[string]*Row) error {
	start := days[0]
	ser := map[string]*series{}
	rows, err := q.Query(ctx, `SELECT symbol,date::text,close::float8,change::float8,volume::float8,amount::float8 FROM prices
 WHERE symbol=ANY($1) AND date BETWEEN $2::date AND $3::date AND close>0 ORDER BY symbol,date`, symbols, start, day)
	if err != nil {
		return err
	}
	for rows.Next() {
		var symbol, date string
		var close, volume, amount float64
		var change *float64
		if err = rows.Scan(&symbol, &date, &close, &change, &volume, &amount); err != nil {
			rows.Close()
			return err
		}
		s := ser[symbol]
		if s == nil {
			s = &series{}
			ser[symbol] = s
		}
		s.closes, s.changes, s.volumes, s.amounts, s.last = append(s.closes, close), append(s.changes, floatsOrNaN(change)), append(s.volumes, volume), append(s.amounts, amount), date
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	// The five days the next day's six-day window shares: each market's and
	// each category's average of the stocks' cut daily percents added up.
	five := days[len(days)-5]
	marketFive, categoryFive := map[string]float64{}, map[string]float64{}
	rows, err = q.Query(ctx, `WITH d AS(
 SELECT p.symbol,p.market,i.industry,sum(trunc((p.change/NULLIF(p.close-p.change,0)*10000)::numeric)/100) s
 FROM prices p JOIN instruments i ON i.symbol=p.symbol AND i.kind='stock'
 WHERE p.date BETWEEN $1::date AND $2::date AND p.market IN ('twse','tpex') AND p.change IS NOT NULL AND p.close>p.change
 GROUP BY p.symbol,p.market,i.industry HAVING count(*)=5)
SELECT market,'',avg(s)::float8 FROM d GROUP BY market
UNION ALL SELECT market,industry,avg(s)::float8 FROM d WHERE industry<>'' GROUP BY market,industry HAVING count(*)>=5`, five, day)
	if err != nil {
		return err
	}
	for rows.Next() {
		var market, industry string
		var avg float64
		if err = rows.Scan(&market, &industry, &avg); err != nil {
			rows.Close()
			return err
		}
		if industry == "" {
			marketFive[market] = avg
		} else {
			categoryFive[market+"|"+industry] = avg
		}
	}
	rows.Close()
	type facts struct {
		etf                     bool
		industry                string
		issued                  float64
		marginToday, marginYest *float64
		marginLimit, short      *float64
		shortLimit              *float64
		shortMarginMin          *float64
		dayTrade, dayTradeSix   *float64
		volumeSix               *float64
		mainBuy, mainSell       *float64
		foreign, trust          *float64
		pe, pb                  *float64
	}
	info := map[string]*facts{}
	rows, err = q.Query(ctx, `SELECT i.symbol,i.kind='etf',COALESCE(i.industry,''),
 COALESCE((SELECT issued FROM shares s WHERE s.symbol=i.symbol AND s.date<=$2::date ORDER BY s.date DESC LIMIT 1),0)::float8,
 (m.payload->>'MarginPurchaseTodayBalance')::float8,(m.payload->>'MarginPurchaseYesterdayBalance')::float8,
 (m.payload->>'MarginPurchaseLimit')::float8,(m.payload->>'ShortSaleTodayBalance')::float8,(m.payload->>'ShortSaleLimit')::float8,
 (SELECT min((x.payload->>'ShortSaleTodayBalance')::float8/NULLIF((x.payload->>'MarginPurchaseTodayBalance')::float8,0)*100)
  FROM dataset_records x WHERE x.dataset='TaiwanStockMarginPurchaseShortSale' AND x.symbol=i.symbol AND x.date BETWEEN $3::date AND $2::date),
 (t.payload->>'Volume')::float8,
 (SELECT sum((x.payload->>'Volume')::float8) FROM dataset_records x WHERE x.dataset='TaiwanStockDayTrading' AND x.symbol=i.symbol AND x.date BETWEEN $3::date AND $2::date),
 (SELECT sum(volume)::float8 FROM prices x WHERE x.symbol=i.symbol AND x.date BETWEEN $3::date AND $2::date),
 b.top_buy::float8,b.top_sell::float8,
 (n.foreign_buy-n.foreign_sell)::float8,(n.trust_buy-n.trust_sell)::float8,
 (e.payload->>'PER')::float8,(e.payload->>'PBR')::float8
 FROM instruments i
 LEFT JOIN dataset_records m ON m.dataset='TaiwanStockMarginPurchaseShortSale' AND m.symbol=i.symbol AND m.date=$2::date
 LEFT JOIN dataset_records t ON t.dataset='TaiwanStockDayTrading' AND t.symbol=i.symbol AND t.date=$2::date
 LEFT JOIN broker_daily b ON b.symbol=i.symbol AND b.date=$2::date
 LEFT JOIN institutional n ON n.symbol=i.symbol AND n.date=$2::date
 LEFT JOIN dataset_records e ON e.dataset='TaiwanStockPER' AND e.symbol=i.symbol AND e.date=$2::date
 WHERE i.symbol=ANY($1)`, symbols, day, days[len(days)-6])
	if err != nil {
		return err
	}
	for rows.Next() {
		var symbol string
		f := &facts{}
		if err = rows.Scan(&symbol, &f.etf, &f.industry, &f.issued, &f.marginToday, &f.marginYest, &f.marginLimit, &f.short, &f.shortLimit,
			&f.shortMarginMin, &f.dayTrade, &f.dayTradeSix, &f.volumeSix, &f.mainBuy, &f.mainSell, &f.foreign, &f.trust, &f.pe, &f.pb); err != nil {
			rows.Close()
			return err
		}
		info[symbol] = f
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, symbol := range symbols {
		row, s, f := cands[symbol], ser[symbol], info[symbol]
		if f == nil {
			f = &facts{}
		}
		if row.Market == "" {
			row.Market = "twse"
		}
		ev := Evidence{}
		if s == nil || s.last != day || len(s.closes) < 6 {
			row.Thresholds = Thresholds{Distance: math.NaN()}
			row.Evidence = ev
			continue
		}
		n := len(s.closes)
		mf, cf := math.NaN(), math.NaN()
		if v, ok := marketFive[row.Market]; ok {
			mf = v
		}
		if v, ok := categoryFive[row.Market+"|"+f.industry]; ok && !f.etf {
			cf = v
		}
		in := Input{Market: row.Market, ETF: f.etf, Closes: s.closes, Changes: s.changes, Volumes: s.volumes, Issued: f.issued,
			MarketFive: mf, CategoryFive: cf, PE: floatsOrNaN(f.pe), NeedsFirst: row.NeedsFirst,
			ShortMargin: math.NaN(), MarginUse: math.NaN(), ShortUse: math.NaN(), ShortMarginMin: math.NaN()}
		if f.marginToday != nil && f.short != nil && *f.marginToday > 0 {
			in.ShortMargin = *f.short / *f.marginToday * 100
			if f.marginLimit != nil && *f.marginLimit > 0 {
				in.MarginUse = *f.marginToday / *f.marginLimit * 100
			}
			if f.shortLimit != nil && *f.shortLimit > 0 {
				in.ShortUse = *f.short / *f.shortLimit * 100
			}
			in.ShortMarginMin = floatsOrNaN(f.shortMarginMin)
		}
		th := Compute(in)
		// Chips.
		pct := func(i int) float64 {
			ch := s.changes[i]
			if math.IsNaN(ch) && i > 0 {
				ch = s.closes[i] - s.closes[i-1]
			}
			return DailyPercent(s.closes[i], ch)
		}
		ev.Percent = pct(n - 1)
		ev.Three = math.Round((pct(n-1)+pct(n-2)+pct(n-3))*100) / 100
		if n >= 6 {
			avg := (s.volumes[n-2] + s.volumes[n-3] + s.volumes[n-4] + s.volumes[n-5] + s.volumes[n-6]) / 5
			if avg > 0 {
				ev.VolumeRatio = ptr(s.volumes[n-1] / avg)
			}
			up, down := Limits(s.closes[n-2], f.etf)
			switch {
			case s.closes[n-1] >= up:
				ev.LimitClose = "up"
			case s.closes[n-1] <= down:
				ev.LimitClose = "down"
			}
		}
		volume := s.volumes[n-1]
		if f.dayTrade != nil && volume > 0 {
			ev.DayTrade = ptr(*f.dayTrade / volume * 100)
		}
		if f.dayTradeSix != nil && f.volumeSix != nil && *f.volumeSix > 0 {
			ev.DayTradeSix = ptr(*f.dayTradeSix / *f.volumeSix * 100)
		}
		if ev.DayTrade != nil && ev.DayTradeSix != nil && *ev.DayTrade > 60 && *ev.DayTradeSix > 60 && f.issued > 0 && f.dayTrade != nil {
			minValue, minLots := 5e8, 5000.0
			if row.Market == "tpex" {
				minValue, minLots = 2e8, 2000
			}
			ev.Clause13 = volume/f.issued*100 > 5 && s.amounts[n-1] > minValue && *f.dayTrade/1000 > minLots
		}
		if f.marginToday != nil && f.marginYest != nil {
			ev.MarginChange = ptr(*f.marginToday - *f.marginYest)
		}
		ev.MarginUse, ev.ShortMargin = ptr(in.MarginUse), ptr(in.ShortMargin)
		if f.mainBuy != nil && f.mainSell != nil {
			ev.MainNet = ptr(math.Round((*f.mainBuy - *f.mainSell) / 1000))
		}
		if f.foreign != nil || f.trust != nil {
			ev.InstNet = ptr(math.Round((floatsOrNaN0(f.foreign) + floatsOrNaN0(f.trust)) / 1000))
		}
		ev.PE, ev.PB = f.pe, f.pb
		ev.Aligned = aligned(th, ev)
		row.Thresholds, row.Evidence, row.input = th, ev, &in
	}
	return nil
}

// aligned is whether D's change and the chips (the main brokers', or the
// foreign investors' and trusts') lean the way the easiest move goes.
func aligned(t Thresholds, ev Evidence) bool {
	if t.Easiest == nil {
		return false
	}
	sign := 1.0
	if !t.Easiest.Up {
		sign = -1
	}
	chips := (ev.MainNet != nil && *ev.MainNet*sign > 0) || (ev.InstNet != nil && *ev.InstNet*sign > 0)
	return ev.Percent*sign > 0 && chips
}

func floatsOrNaN0(v *float64) float64 {
	if v == nil {
		return 0
	}
	return *v
}

// signature is what a version's day was read from.
func signature(alg Algorithm, rows []Row) string {
	b, _ := json.Marshal(rows)
	return fmt.Sprintf("%s|%s|%d|%x", Version, alg.ID, len(rows), hash(b))
}

func hash(b []byte) uint64 {
	var h uint64 = 14695981039346656037
	for _, c := range b {
		h ^= uint64(c)
		h *= 1099511628211
	}
	return h
}

// Refresh computes a day again and saves each version whose grading of it
// changed.
func Refresh(ctx context.Context, s *store.Store, day string) (bool, error) {
	rows, err := ComputeDay(ctx, s.DB, day)
	if err != nil {
		return false, err
	}
	changed := false
	for _, alg := range Algorithms {
		graded := make([]Row, len(rows))
		for i, r := range rows {
			r.Thresholds, r.Evidence, r.Level = alg.Apply(alg.read(r, day))
			graded[i] = r
		}
		sig := signature(alg, graded)
		var old string
		_ = s.DB.QueryRow(ctx, `SELECT signature FROM disposition_watch_days WHERE date=$1::date AND version=$2`, day, alg.ID).Scan(&old)
		if old == sig {
			continue
		}
		changed = true
		if err := save(ctx, s, day, alg.ID, sig, graded); err != nil {
			return changed, err
		}
	}
	return changed, nil
}

func save(ctx context.Context, s *store.Store, day, version, sig string, rows []Row) error {
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM disposition_watch WHERE date=$1::date AND version=$2`, day, version); err != nil {
			return err
		}
		for _, r := range rows {
			th, _ := json.Marshal(r.Thresholds)
			ev, _ := json.Marshal(r.Evidence)
			var distance *float64
			if !math.IsNaN(r.Thresholds.Distance) {
				distance = &r.Thresholds.Distance
			}
			routes := r.Routes
			if routes == nil {
				routes = []string{}
			}
			if _, err := tx.Exec(ctx, `INSERT INTO disposition_watch(date,version,symbol,market,name,routes,needs_first,official,situation,level,distance,thresholds,evidence)
 VALUES($1::date,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, day, version, r.Symbol, r.Market, r.Name, routes, r.NeedsFirst, r.Official, r.Situation, r.Level, distance, th, ev); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `INSERT INTO disposition_watch_days(date,version,signature,row_count,computed_at) VALUES($1::date,$2,$3,$4,now())
 ON CONFLICT(date,version) DO UPDATE SET signature=excluded.signature,row_count=excluded.row_count,computed_at=now()`, day, version, sig, len(rows))
		return err
	})
}

// Sync computes the latest business days again (their figures keep
// arriving through the evening) and the days not computed yet, oldest
// first, for budget at most. A day waits while a range of the exchanges'
// lists its window reads is still being imported.
func Sync(ctx context.Context, s *store.Store, now time.Time, budget time.Duration) error {
	deadline := time.Now().Add(budget)
	today := now.Format(time.DateOnly)
	recent, err := businessDays(ctx, s.DB, today, 5)
	if err != nil {
		return err
	}
	// A day is ready once both exchanges' attention lists of it are read and
	// no range its window reads is waiting.
	ready := func(day string) (bool, error) {
		var ok bool
		err := s.DB.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM exchange_notice_imports WHERE imported_at IS NULL AND kind IN ('attention','disposition')
 AND start_date<=$1::date AND end_date>=$1::date-interval '50 days')
 AND (SELECT count(DISTINCT market) FROM exchange_notice_imports WHERE kind='attention' AND imported_at IS NOT NULL
 AND start_date<=$1::date AND end_date>=$1::date)=2`, day).Scan(&ok)
		return ok, err
	}
	for i := len(recent) - 1; i >= 0 && time.Now().Before(deadline); i-- {
		if recent[i] < First {
			continue
		}
		if ok, err := ready(recent[i]); err != nil || !ok {
			if err != nil {
				return err
			}
			continue
		}
		if _, err := Refresh(ctx, s, recent[i]); err != nil {
			return fmt.Errorf("%s: %w", recent[i], err)
		}
	}
	for time.Now().Before(deadline) {
		var day string
		err := s.DB.QueryRow(ctx, `SELECT c.date::text FROM calendar c WHERE c.market='all' AND c.is_open AND c.date BETWEEN $1::date AND $2::date
 AND (SELECT count(*) FROM disposition_watch_days d WHERE d.date=c.date)<$3
 AND NOT EXISTS(SELECT 1 FROM exchange_notice_imports x WHERE x.imported_at IS NULL AND x.kind IN ('attention','disposition')
  AND x.start_date<=c.date AND x.end_date>=c.date-interval '50 days')
 AND (SELECT count(DISTINCT y.market) FROM exchange_notice_imports y WHERE y.kind='attention' AND y.imported_at IS NOT NULL
  AND y.start_date<=c.date AND y.end_date>=c.date)=2
 ORDER BY c.date LIMIT 1`, First, today, len(Algorithms)).Scan(&day)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = Refresh(ctx, s, day); err != nil {
			return fmt.Errorf("%s: %w", day, err)
		}
	}
	return nil
}

// Invalidate drops the computed days a re-read range of the lists reaches.
func Invalidate(ctx context.Context, s *store.Store, from, to string) error {
	_, err := s.DB.Exec(ctx, `DELETE FROM disposition_watch_days WHERE date BETWEEN $1::date AND $2::date+interval '50 days'`, from, to)
	return err
}
