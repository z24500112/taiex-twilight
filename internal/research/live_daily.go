package research

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"

	"twstock/internal/realtime"
	"twstock/internal/store"
)

// LiveDailyAlgorithm judges a notification rule during the session on a
// provisional daily bar: today's quote so far stands in for today's day, so
// moving averages, Bollinger bands and the other price indicators include
// today's price, as a trading terminal's daily-chart alert does. Fields the
// day's prices do not give (institutional and broker flows, margin,
// valuation, filings, events, the market index) read the trading day
// before (user, 2026-12-19).
const LiveDailyAlgorithm = "live-daily-v1"

// liveSeedRows seeds the recursive indicators (EMA, KD, MACD, RSI, ATR) of a
// live scan: a screening seeds them from 2000 days, which is too much to keep
// in memory for the whole market; after 300 rows the difference is far below
// any displayed digit.
const liveSeedRows = 300

// seededSource is a loadSource that seeds recursive indicators from fewer rows.
type seededSource interface{ seedRows() int }

// LiveToday reports a field a live rule reads from today's provisional bar:
// the bar fields (prices, volume and the indicators computed from them) and
// the day's own price fields. Any other field reads the trading day before.
func LiveToday(id string) bool {
	f, ok := FieldByID(id)
	return ok && !f.Intraday && !f.Position && (f.Frequency == "bar" || (f.Frequency == "daily" && f.Source == "prices"))
}

// Live is d with every field that reads the trading day before shifted back
// one bar, its lags, windows and crosses included, so today's bar is the
// provisional one for price fields and yesterday for the rest.
func (d ScreenDefinition) Live() ScreenDefinition {
	d.Condition = liveCondition(d.Condition)
	d.Sort = liveOperand(d.Sort)
	return d
}

func liveCondition(c Condition) Condition {
	c.Left, c.Right = liveOperand(c.Left), liveOperand(c.Right)
	if len(c.Children) > 0 {
		children := make([]Condition, len(c.Children))
		for i, ch := range c.Children {
			children[i] = liveCondition(ch)
		}
		c.Children = children
	}
	return c
}

func liveOperand(o Operand) Operand {
	if o.Field == "" || intradayField(o.Field) || LiveToday(o.Field) {
		return o
	}
	if f, ok := FieldByID(o.Field); !ok || f.Position {
		return o
	}
	o.Lag++
	return o
}

// ValidateLive checks a notification rule's definition: a 快速選股 condition
// and scope, not a Pine indicator.
func (d ScreenDefinition) ValidateLive() error {
	if d.Pine != nil {
		return fmt.Errorf("通知規則不能使用 Pine 指標")
	}
	return d.Validate()
}

// IntradayOperands are the 盤中價 operands d reads, its sort included.
func IntradayOperands(d ScreenDefinition) []Operand {
	return intradayOperands(d.Condition, d.Sort)
}

// LiveLoadKey names what loading a stock for d reads: rules with the same
// key can share a LiveLoader's rows.
func LiveLoadKey(d ScreenDefinition) string {
	r := d.Live().Research()
	fields := slices.Sorted(maps.Keys(NeededFields(r)))
	return fmt.Sprintf("%d|%d|%s", ScreenLookback(r), r.HornLookback, strings.Join(fields, ","))
}

// LiveLoader loads one stock for a day's live scans: its rows up to the day
// are read once, and each scan rebuilds the day's bar from the quote it is
// given. Use one LiveLoader from one goroutine at a time.
type LiveLoader struct {
	cache *screenCache
	date  string
}

func NewLiveLoader(s *store.Store, symbol, date string) *LiveLoader {
	return &LiveLoader{cache: newScreenCache(s, symbol, date), date: date}
}

// Load reads inst for d (a rule's Live definition's Research) with today's
// bar from q; a nil q, or a quote without a trade today, leaves today a gap.
func (l *LiveLoader) Load(ctx context.Context, d Definition, inst Instrument, q *realtime.Quote) (Input, error) {
	return load(ctx, l.cache.db.s, liveSource{l.cache, l.date, q}, d, inst, l.date, l.date, true, EngineVersion)
}

// liveSource is a stock's cached rows with today's core row priced from the
// live quote.
type liveSource struct {
	loadSource
	date  string
	quote *realtime.Quote
}

func (l liveSource) seedRows() int { return liveSeedRows }

func (l liveSource) coreRows(ctx context.Context, inst Instrument, start, end string) ([]map[string]any, error) {
	rows, err := l.loadSource.coreRows(ctx, inst, start, end)
	if err != nil || end < l.date || start > l.date {
		return rows, err
	}
	i := len(rows) - 1
	if i < 0 || text(rows[i]["date"]) != l.date {
		if i >= 0 && text(rows[i]["date"]) > l.date {
			return rows, nil
		}
		rows = append(rows, map[string]any{"date": l.date, "market": inst.Market, "has_price": false, "confirmed_zero": false})
		i = len(rows) - 1
	}
	// The cache keeps the row as it was read.
	rows[i] = maps.Clone(rows[i])
	LiveRow(rows[i], l.quote)
	return rows, nil
}

// LiveRow prices a day's core row from the live quote: the day so far, open
// to the latest trade. A quote without a trade today leaves the row as it is.
func LiveRow(row map[string]any, q *realtime.Quote) bool {
	if q == nil || q.Close == nil || q.Open == nil || q.High == nil || q.Low == nil || q.TotalVolume == nil || *q.TotalVolume <= 0 || *q.Close <= 0 || *q.Open <= 0 {
		return false
	}
	row["open"], row["high"], row["low"], row["close"] = *q.Open, *q.High, *q.Low, *q.Close
	row["volume"] = float64(*q.TotalVolume)
	row["amount"] = nil
	if q.TotalAmount != nil {
		row["amount"] = *q.TotalAmount
	}
	row["change"] = nil
	if q.Change != nil {
		row["change"] = *q.Change
	}
	row["has_price"] = true
	row["source"] = "realtime"
	return true
}

// LiveEvaluate judges a notification rule d (as saved) on input, loaded by a
// LiveLoader for date, with today's 盤中價 values. The result is as
// ScreenEvaluate's; its operands are d's own, not the shifted ones.
func LiveEvaluate(d ScreenDefinition, input Input, date string, intraday map[string]any, info map[string]ChipFieldInfo) map[string]any {
	for i := range input.Daily {
		if input.Daily[i].Date != date || (len(intraday) == 0 && len(info) == 0) {
			continue
		}
		b := &input.Daily[i]
		values := maps.Clone(b.Values)
		if values == nil {
			values = map[string]any{}
		}
		maps.Copy(values, intraday)
		fieldInfo := maps.Clone(b.FieldInfo)
		if fieldInfo == nil {
			fieldInfo = map[string]ChipFieldInfo{}
		}
		maps.Copy(fieldInfo, info)
		b.Values, b.FieldInfo = values, fieldInfo
	}
	result := screenEvaluate(d.Live(), input, date, false)
	if operands, ok := result["operands"].([]map[string]any); ok {
		own := d.ResultOperands()
		if len(own) == len(operands) {
			for i := range operands {
				operands[i]["operand"] = own[i]
			}
		}
	}
	result["algorithm"] = LiveDailyAlgorithm
	return result
}
