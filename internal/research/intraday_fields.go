package research

import (
	"context"
	"fmt"
	"math"
	"slices"
	"sort"
	"time"

	"twstock/internal/realtime"
)

// IntradayAlgorithm computes the 盤中價 fields: a stock's day from the open
// up to a time, read from the official minute K of a past day or from the
// live quotes of today (user, 2026-12-16).
const IntradayAlgorithm = "intraday-fields-v1"

// IntradayLatest is the time 「最新」: the data time of a live screening,
// the whole regular session of a past day.
const IntradayLatest = "latest"

// IntradayTimes are the editor's fixed times. Any minute 09:01–13:30 is
// valid; 13:30 is the close, the closing call auction included.
var IntradayTimes = []string{"09:05", "09:15", "09:30", "10:00", "10:30", "11:00", "12:00", "13:00", "13:25"}

const (
	intradayOpen  = 9 * 60
	intradayClose = 13*60 + 30
	// The volume ratio compares the same time on this many trading days before.
	intradayRatioDays = 5
)

func intradayField(id string) bool {
	f, ok := FieldByID(id)
	return ok && f.Intraday
}

// intradayMinute parses a time of the 盤中價 fields; IntradayLatest is -1.
func intradayMinute(at string) (int, bool) {
	if at == IntradayLatest {
		return -1, true
	}
	t, err := time.Parse("15:04", at)
	if err != nil || t.Format("15:04") != at {
		return 0, false
	}
	m := t.Hour()*60 + t.Minute()
	return m, m > intradayOpen && m <= intradayClose
}

// intradayText is how a time reads in a reason: 「最新」 or 10:00.
func intradayText(at string) string {
	if at == IntradayLatest {
		return "最新"
	}
	return at
}

// intradayOperands are the 盤中價 operands of a screening, its sort
// included.
func intradayOperands(c Condition, sort Operand) []Operand {
	out := []Operand{}
	var walk func(Condition)
	walk = func(c Condition) {
		for _, o := range []Operand{c.Left, c.Right} {
			if o.Field != "" && intradayField(o.Field) && !slices.Contains(out, o) {
				out = append(out, o)
			}
		}
		for _, ch := range c.Children {
			walk(ch)
		}
	}
	walk(c)
	if sort.Field != "" && intradayField(sort.Field) && !slices.Contains(out, sort) {
		out = append(out, sort)
	}
	return out
}

// HasIntraday reports a screening that reads 盤中價 fields: it is judged at
// their time, with every other field from the trading day before.
func (d ScreenDefinition) HasIntraday() bool {
	return d.Pine == nil && len(intradayOperands(d.Condition, d.Sort)) > 0
}

// intradayFieldsNow: a 盤中價 field is the day's value at a time. It takes a
// valid time and no lag, window or aggregate, and sits in no count,
// consecutive or cross condition; within is whether c is inside one. Other
// fields take no time.
func intradayFieldsNow(c Condition, within bool) error {
	within = within || c.Op == "count" || c.Op == "consecutive" || c.Op == "cross_up" || c.Op == "cross_down"
	for _, o := range []Operand{c.Left, c.Right} {
		if e := intradayOperandNow(o, within); e != nil {
			return e
		}
	}
	for _, child := range c.Children {
		if e := intradayFieldsNow(child, within); e != nil {
			return e
		}
	}
	return nil
}

func intradayOperandNow(o Operand, within bool) error {
	if o.Field == "" || !intradayField(o.Field) {
		if o.At != "" {
			return fmt.Errorf("只有盤中價欄位可以選時間點")
		}
		return nil
	}
	f, _ := FieldByID(o.Field)
	if _, ok := intradayMinute(o.At); !ok {
		return fmt.Errorf("%s的時間點須為「最新」或 09:01～13:30", f.Name)
	}
	if within || o.Lag != 0 || o.Window > 1 || o.Aggregate != "" || o.Period != 0 {
		return fmt.Errorf("%s只取當天到該時間的值，不能往前取值、做期間統計或交叉判斷", f.Name)
	}
	return nil
}

// intradayBar is one minute of a stock's regular session: an official
// minute K, or a minute sampled from the live quotes with the exchange's
// cumulative volume and average price at its last sample.
type intradayBar struct {
	minute                         int // the minute it starts, from midnight
	open, high, low, close, volume float64
	total, average                 *float64
}

// intradayDay is what a stock's 盤中價 fields are read from on a day.
type intradayDay struct {
	bars []intradayBar
	// reason is why the day's minutes cannot be read; empty if they can.
	reason    string
	reference float64
	// live: today's quote, the minutes sampled so far and the minute the
	// data reached (its time, floored).
	live  bool
	quote *realtime.Quote
	now   int
}

// intradayPoint is a stock's day from the open up to a time.
type intradayPoint struct {
	price, high, low, volume, average float64
	averageKnown                      bool
}

// cutoff is the first minute a time leaves out: a time's minute itself (the
// price at 10:00 is the last trade before it), past the close at 13:30.
func (d intradayDay) cutoff(at string) int {
	m, _ := intradayMinute(at)
	if m < 0 {
		if d.live {
			return d.now + 1
		}
		return intradayClose + 1
	}
	if m >= intradayClose {
		return intradayClose + 1
	}
	return m
}

// point is the day up to at, or why it is unknown.
func (d intradayDay) point(at string) (intradayPoint, string) {
	if d.reason != "" {
		return intradayPoint{}, d.reason
	}
	if d.live {
		m, _ := intradayMinute(at)
		if m < 0 {
			q := d.quote
			if q == nil || q.Close == nil || q.High == nil || q.Low == nil || q.TotalVolume == nil {
				return intradayPoint{}, "今天尚無成交"
			}
			p := intradayPoint{price: *q.Close, high: *q.High, low: *q.Low, volume: float64(*q.TotalVolume)}
			if q.Average != nil && *q.Average > 0 {
				p.average, p.averageKnown = *q.Average, true
			}
			if d.now >= intradayClose {
				// After the close the quote adds the 14:30 fixed-price
				// trades; the regular session's volume is its last sample.
				for _, b := range d.bars {
					if b.minute <= intradayClose && b.total != nil {
						p.volume = *b.total
					}
				}
			}
			return p, ""
		}
		if m > d.now {
			return intradayPoint{}, "尚未到 " + at
		}
	}
	cut := d.cutoff(at)
	var p intradayPoint
	traded, amount := false, 0.
	for _, b := range d.bars {
		if b.minute >= cut {
			break
		}
		// A sampled minute whose cumulative volume is still 0 has no trade
		// yet: its price is the previous close.
		if b.volume <= 0 && (b.total == nil || *b.total <= 0) {
			continue
		}
		if !traded {
			p.high, p.low = b.high, b.low
		}
		traded = true
		p.price = b.close
		p.high, p.low = math.Max(p.high, b.high), math.Min(p.low, b.low)
		if !d.live {
			p.volume += b.volume
		} else if b.total != nil {
			// A sampled minute holds the exchange's cumulative volume.
			p.volume = *b.total
		}
		amount += b.close * b.volume
		if b.average != nil {
			p.average, p.averageKnown = *b.average, *b.average > 0
		}
	}
	if !traded || p.volume <= 0 {
		return intradayPoint{}, "到 " + intradayText(at) + " 前沒有成交"
	}
	if !d.live {
		// Official minutes have no amount: the average weighs each minute's
		// close by its volume, an approximation of the exchange's.
		p.average, p.averageKnown = amount/p.volume, true
	}
	return p, ""
}

// intradayValues are a day's values of the operands, keyed as the operands
// read them, with the reason of each unknown one. previous are the trading
// days before, newest first, for the volume ratio.
func intradayValues(day intradayDay, previous []intradayDay, operands []Operand) (map[string]any, map[string]ChipFieldInfo) {
	values, info := map[string]any{}, map[string]ChipFieldInfo{}
	for _, o := range operands {
		key := operandKey(o)
		p, reason := day.point(o.At)
		var value any
		if reason == "" {
			switch o.Field {
			case "intraday_price":
				value = p.price
			case "intraday_high":
				value = p.high
			case "intraday_low":
				value = p.low
			case "intraday_volume_lots":
				value = p.volume / 1000
			case "intraday_vwap":
				if p.averageKnown {
					value = p.average
				} else {
					reason = "缺盤中均價"
				}
			case "intraday_change":
				if day.reference > 0 {
					value = p.price/day.reference - 1
				} else {
					reason = "缺當日平盤參考價"
				}
			case "intraday_volume_ratio":
				value, reason = intradayRatio(day, previous, o.At, p.volume)
			}
		}
		if reason != "" {
			info[key] = ChipFieldInfo{Status: "unknown", Reason: reason}
			continue
		}
		values[key] = value
	}
	return values, info
}

// intradayRatio is the volume up to at over the mean of the same time's on
// the trading days before. A live 「最新」 compares the minute it reached.
func intradayRatio(day intradayDay, previous []intradayDay, at string, volume float64) (any, string) {
	if len(previous) < intradayRatioDays {
		return nil, fmt.Sprintf("前 %d 個交易日同時段資料不完整", intradayRatioDays)
	}
	same := at
	if m, _ := intradayMinute(at); m < 0 && day.live {
		same = fmt.Sprintf("%02d:%02d", (day.now+1)/60, (day.now+1)%60)
		if day.now+1 >= intradayClose {
			same = IntradayLatest
		}
	}
	sum := 0.
	for _, before := range previous[:intradayRatioDays] {
		p, reason := before.point(same)
		if reason != "" {
			return nil, fmt.Sprintf("前 %d 個交易日同時段資料不完整", intradayRatioDays)
		}
		sum += p.volume
	}
	if sum <= 0 {
		return nil, fmt.Sprintf("前 %d 個交易日同時段沒有成交", intradayRatioDays)
	}
	return volume / (sum / intradayRatioDays), ""
}

// IntradayLive is a live screening's data: today's quotes as the run read
// them, and the time they reached.
type IntradayLive struct {
	Date   string
	Time   time.Time
	Quotes map[string]realtime.Quote
}

// ReadIntradayLive reads today's quotes once for a whole live screening.
func ReadIntradayLive(ctx context.Context, db screenQuery, date string) (*IntradayLive, error) {
	rows, err := db.Query(ctx, `SELECT payload FROM realtime_quotes WHERE trading_date=$1::date`, date)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	live := &IntradayLive{Date: date, Quotes: map[string]realtime.Quote{}}
	for rows.Next() {
		var q realtime.Quote
		if err := rows.Scan(&q); err != nil {
			return nil, err
		}
		live.Quotes[q.Symbol] = q
		if q.SourceTime.After(live.Time) {
			live.Time = q.SourceTime
		}
	}
	return live, rows.Err()
}

// completeMinutes: a day's official minutes are complete when the tape
// evidence certified its quiet minutes, or none is absent.
var completeMinutes = []string{"verified", "not_needed"}

// LoadIntraday reads the 盤中價 values of symbol on dates, keyed by date.
// days are the market's trading days, oldest first, back far enough for the
// volume ratio; live is a live screening's data of today, or nil.
func LoadIntraday(ctx context.Context, db screenQuery, symbol string, dates, days []string, operands []Operand, live *IntradayLive) (map[string]map[string]any, map[string]map[string]ChipFieldInfo, error) {
	values, info, _, err := LoadIntradayTrading(ctx, db, symbol, dates, days, operands, nil, live)
	return values, info, err
}

// IntradayFill is where an order decided at a time fills: the first official
// minute after that time with a trade, at its open (research-v19; user,
// 2026-12-16: 10:00 judged, 10:01 filled). Price 0 is no trade to the close;
// Missing, minutes that cannot be read.
type IntradayFill struct {
	Minute  string  `json:"minute,omitempty"`
	Price   float64 `json:"price,omitempty"`
	Volume  float64 `json:"volume,omitempty"`
	Missing string  `json:"missing,omitempty"`
}

// fill is the day's fill of an order decided at at.
func (d intradayDay) fill(at string) IntradayFill {
	if d.reason != "" {
		return IntradayFill{Missing: d.reason}
	}
	m, _ := intradayMinute(at)
	for _, b := range d.bars {
		if b.minute > m && b.minute <= intradayClose && b.volume > 0 && b.open > 0 {
			return IntradayFill{Minute: fmt.Sprintf("%02d:%02d", b.minute/60, b.minute%60), Price: b.open, Volume: b.volume}
		}
	}
	return IntradayFill{}
}

// LoadIntradayTrading is LoadIntraday with, for a backtest, the fill of an
// order decided at each of times on each date.
func LoadIntradayTrading(ctx context.Context, db screenQuery, symbol string, dates, days []string, operands []Operand, times []string, live *IntradayLive) (map[string]map[string]any, map[string]map[string]ChipFieldInfo, map[string]map[string]IntradayFill, error) {
	values, info, fills := map[string]map[string]any{}, map[string]map[string]ChipFieldInfo{}, map[string]map[string]IntradayFill{}
	if len(dates) == 0 || len(operands) == 0 {
		return values, info, fills, nil
	}
	ratio := false
	for _, o := range operands {
		ratio = ratio || o.Field == "intraday_volume_ratio"
	}
	before := func(date string) []string {
		j := sort.SearchStrings(days, date)
		out := []string{}
		for k := j - 1; k >= 0 && len(out) < intradayRatioDays; k-- {
			out = append(out, days[k])
		}
		return out
	}
	first := dates[0]
	if ratio {
		if b := before(first); len(b) > 0 {
			first = b[len(b)-1]
		}
	}
	last := dates[len(dates)-1]
	official := map[string]*intradayDay{}
	rows, err := db.Query(ctx, `SELECT date::text,(extract(hour FROM minute AT TIME ZONE 'Asia/Taipei')*60+extract(minute FROM minute AT TIME ZONE 'Asia/Taipei'))::int,
 open::float8,high::float8,low::float8,close::float8,coalesce(volume,0)::float8 FROM official_minutes
 WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date AND session='regular' ORDER BY minute`, symbol, first, last)
	if err != nil {
		return nil, nil, nil, err
	}
	for rows.Next() {
		var date string
		var b intradayBar
		if err = rows.Scan(&date, &b.minute, &b.open, &b.high, &b.low, &b.close, &b.volume); err != nil {
			rows.Close()
			return nil, nil, nil, err
		}
		if b.minute > intradayClose {
			continue
		}
		if official[date] == nil {
			official[date] = &intradayDay{}
		}
		official[date].bars = append(official[date].bars, b)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	certified := map[string]bool{}
	rows, err = db.Query(ctx, `SELECT date::text FROM minute_evidence_checks WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date AND status=ANY($4)`, symbol, first, last, completeMinutes)
	if err != nil {
		return nil, nil, nil, err
	}
	for rows.Next() {
		var date string
		if err = rows.Scan(&date); err != nil {
			rows.Close()
			return nil, nil, nil, err
		}
		certified[date] = true
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	references := map[string]float64{}
	rows, err = db.Query(ctx, `SELECT DISTINCT ON (date) date::text,(payload->>'reference_price')::float8 FROM dataset_records
 WHERE dataset='TaiwanStockPriceLimit' AND symbol=$1 AND date BETWEEN $2::date AND $3::date AND payload ? 'reference_price' ORDER BY date,revision DESC`, symbol, first, last)
	if err != nil {
		return nil, nil, nil, err
	}
	for rows.Next() {
		var date string
		var reference float64
		if err = rows.Scan(&date, &reference); err != nil {
			rows.Close()
			return nil, nil, nil, err
		}
		references[date] = reference
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	officialDay := func(date string) intradayDay {
		d := official[date]
		if d == nil {
			return intradayDay{reason: "該日沒有官方分鐘 K"}
		}
		day := *d
		if !certified[date] && !everyMinute(day.bars) {
			day.reason = "分鐘資料有未確認的缺段"
		}
		day.reference = references[date]
		return day
	}
	for _, date := range dates {
		day := officialDay(date)
		if live != nil && date == live.Date {
			day, err = liveDay(ctx, db, symbol, live, operands)
			if err != nil {
				return nil, nil, nil, err
			}
			if r := references[date]; r > 0 {
				day.reference = r
			}
		}
		var previous []intradayDay
		if ratio {
			for _, b := range before(date) {
				previous = append(previous, officialDay(b))
			}
		}
		values[date], info[date] = intradayValues(day, previous, operands)
		if len(times) > 0 {
			fills[date] = map[string]IntradayFill{}
			for _, at := range times {
				fills[date][at] = day.fill(at)
			}
		}
	}
	return values, info, fills, nil
}

// everyMinute: a regular session with a trade in every continuous minute,
// 09:00–13:24, needs no evidence of quiet minutes.
func everyMinute(bars []intradayBar) bool {
	seen := map[int]bool{}
	for _, b := range bars {
		seen[b.minute] = true
	}
	for m := intradayOpen; m < 13*60+25; m++ {
		if !seen[m] {
			return false
		}
	}
	return true
}

// liveDay is today's quote of symbol, with the minutes sampled before the
// data time when an operand asks for a time.
func liveDay(ctx context.Context, db screenQuery, symbol string, live *IntradayLive, operands []Operand) (intradayDay, error) {
	t := live.Time.In(realtime.Taipei)
	day := intradayDay{live: true, now: min(t.Hour()*60+t.Minute(), intradayClose)}
	if q, ok := live.Quotes[symbol]; ok {
		day.quote = &q
		if q.Close != nil && q.Change != nil {
			day.reference = *q.Close - *q.Change
		}
	}
	timed := day.now >= intradayClose
	for _, o := range operands {
		timed = timed || o.At != IntradayLatest || o.Field == "intraday_volume_ratio"
	}
	if !timed {
		return day, nil
	}
	rows, err := db.Query(ctx, `SELECT (extract(hour FROM minute AT TIME ZONE 'Asia/Taipei')*60+extract(minute FROM minute AT TIME ZONE 'Asia/Taipei'))::int,
 open::float8,high::float8,low::float8,close::float8,coalesce(volume,0)::float8,last_total::float8,average::float8 FROM sampled_minutes
 WHERE date=$1::date AND symbol=$2 AND session='regular' AND minute<=$3 ORDER BY minute`, live.Date, symbol, live.Time)
	if err != nil {
		return day, err
	}
	defer rows.Close()
	for rows.Next() {
		var b intradayBar
		if err := rows.Scan(&b.minute, &b.open, &b.high, &b.low, &b.close, &b.volume, &b.total, &b.average); err != nil {
			return day, err
		}
		day.bars = append(day.bars, b)
	}
	return day, rows.Err()
}

// IntradayTradingDays are the market's trading days from the trading days
// before start, enough for the volume ratio, to end.
func IntradayTradingDays(ctx context.Context, db screenQuery, start, end string) ([]string, error) {
	rows, err := db.Query(ctx, `SELECT date::text FROM (
		SELECT date FROM calendar WHERE is_open AND date BETWEEN $1::date-30 AND $2::date
		UNION SELECT date FROM prices WHERE date BETWEEN $1::date-30 AND $2::date
	) d ORDER BY date`, start, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	days := []string{}
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			return nil, err
		}
		days = append(days, d)
	}
	return days, rows.Err()
}

// intradayView is the bars a screening with 盤中價 fields judges date on:
// the trading days before it, the last of them with the date's 盤中價
// values, so every other field reads the day before.
func intradayView(daily []Bar, date string, values map[string]any, info map[string]ChipFieldInfo) ([]Bar, int) {
	j := sort.Search(len(daily), func(k int) bool { return daily[k].Date >= date })
	view := slices.Clone(daily[:j])
	last := Bar{Date: date, Key: date}
	if j > 0 {
		last = view[j-1]
	}
	merged := map[string]any{}
	for k, v := range last.Values {
		merged[k] = v
	}
	for k, v := range values {
		merged[k] = v
	}
	fieldInfo := map[string]ChipFieldInfo{}
	for k, v := range last.FieldInfo {
		fieldInfo[k] = v
	}
	for k, v := range info {
		fieldInfo[k] = v
	}
	last.Values, last.FieldInfo = merged, fieldInfo
	if j > 0 {
		view[j-1] = last
	} else {
		view = append(view, last)
	}
	return view, len(view) - 1
}

// intradayKeyOf is the bar value a 盤中價 operand reads.
func intradayKeyOf(o Operand) string {
	return o.Field + "@" + o.At
}
