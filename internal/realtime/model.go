package realtime

import (
	"math"
	"sort"
	"strings"
	"time"
	"twstock/internal/provider"
)

var Taipei, _ = time.LoadLocation("Asia/Taipei")

type Quote struct {
	Symbol      string    `json:"symbol"`
	Name        string    `json:"name"`
	Market      string    `json:"market"`
	Kind        string    `json:"kind"`
	Industry    string    `json:"industry"`
	SourceTime  time.Time `json:"source_time"`
	FetchedAt   time.Time `json:"fetched_at"`
	TradingDate string    `json:"trading_date"`
	Close       *float64  `json:"close"`
	Open        *float64  `json:"open"`
	High        *float64  `json:"high"`
	Low         *float64  `json:"low"`
	Change      *float64  `json:"change"`
	ChangeRate  *float64  `json:"change_rate"`
	Average     *float64  `json:"average"`
	TotalVolume *int64    `json:"total_volume"`
	TotalAmount *float64  `json:"total_amount"`
	VolumeRatio *float64  `json:"volume_ratio"`
	BuyPrice    *float64  `json:"buy_price"`
	SellPrice   *float64  `json:"sell_price"`
	BuyVolume   *int64    `json:"buy_volume"`
	SellVolume  *int64    `json:"sell_volume"`
}
type Instrument struct{ Name, Market, Kind, Industry string }

func ParseTime(s string) (time.Time, error) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02 15:04:05.999999999", "2006-01-02 15:04:05", "2006-01-02T15:04:05.999999999"} {
		t, e := time.ParseInLocation(layout, s, Taipei)
		if e == nil {
			return t, nil
		}
	}
	return time.ParseInLocation("2006-01-02", s, Taipei)
}
func Shares(n *float64, market string) *int64 {
	if n == nil || math.IsNaN(*n) || math.IsInf(*n, 0) {
		return nil
	}
	f := *n
	if market == "twse" || market == "tpex" {
		f *= 1000
	}
	v := int64(math.Round(f))
	return &v
}
func DecodeQuote(r map[string]any, info Instrument, now time.Time) (Quote, bool) {
	t, e := ParseTime(provider.S(r, "date"))
	if e != nil {
		return Quote{}, false
	}
	q := Quote{Symbol: provider.S(r, "stock_id"), Name: info.Name, Market: info.Market, Kind: info.Kind, Industry: info.Industry, SourceTime: t, FetchedAt: now, TradingDate: t.In(Taipei).Format("2006-01-02")}
	q.Close = provider.N(r, "close")
	if q.Close == nil || *q.Close <= 0 {
		return q, false
	}
	q.Open = provider.N(r, "open")
	q.High = provider.N(r, "high")
	q.Low = provider.N(r, "low")
	q.Change = provider.N(r, "change_price")
	q.ChangeRate = provider.N(r, "change_rate")
	q.Average = provider.N(r, "average_price")
	q.TotalVolume = Shares(provider.N(r, "total_volume"), info.Market)
	q.TotalAmount = provider.N(r, "total_amount")
	q.VolumeRatio = provider.N(r, "volume_ratio")
	q.BuyPrice = provider.N(r, "buy_price")
	q.SellPrice = provider.N(r, "sell_price")
	q.BuyVolume = Shares(provider.N(r, "buy_volume"), info.Market)
	q.SellVolume = Shares(provider.N(r, "sell_volume"), info.Market)
	if info.Market == "emerging" {
		q.Open = nil
	}
	return q, q.Symbol != ""
}

type Bar struct {
	Start         time.Time  `json:"start"`
	End           time.Time  `json:"end"`
	Date          string     `json:"date"`
	Session       string     `json:"session"`
	Open          float64    `json:"open"`
	High          float64    `json:"high"`
	Low           float64    `json:"low"`
	Close         float64    `json:"close"`
	Volume        *int64     `json:"volume"`
	Average       *float64   `json:"average,omitempty"`
	Source        string     `json:"source"`
	Missing       bool       `json:"missing"`
	GapBefore     bool       `json:"gap_before"`
	Forming       bool       `json:"forming"`
	Revision      int64      `json:"revision"`
	VerifiedUntil *time.Time `json:"-"`
	Observations  int        `json:"observations"`
	Change        *float64   `json:"change"`
	ChangeRate    *float64   `json:"change_rate"`
	onlyQuotes    bool
}

// MarkHistoryGaps distinguishes normal overnight closures from unobserved
// trading days and truncated sessions before allowing indicator warmup reuse.
func MarkHistoryGaps(bars []Bar, tradingDates []string, market string) {
	markHistoryGaps(bars, tradingDates, func(string) string { return market }, false)
}

const continuousCloseMinute = 13*60 + 25

func listedMarket(market string) bool { return market == "twse" || market == "tpex" }

func markHistoryGaps(bars []Bar, tradingDates []string, marketAt func(string) string, continuous bool) {
	previous := map[string]Bar{}
	for i := range bars {
		b := &bars[i]
		if p, ok := previous[b.Session]; ok {
			if p.Date == b.Date {
				b.GapBefore = b.unobservedMinutes(p.End, b.Start, marketAt(b.Date), b.Start)
			} else {
				market := marketAt(p.Date)
				endMinute := 13*60 + 31
				if market == "emerging" {
					endMinute = 15*60 + 1
				} else if continuous && listedMarket(market) {
					endMinute = continuousCloseMinute
				}
				startMinute := 9 * 60
				if b.Session == "afterhours" {
					endMinute = 14*60 + 31
					startMinute = 14*60 + 30
				}
				pt, bt := p.End.In(Taipei), b.Start.In(Taipei)
				end := time.Date(pt.Year(), pt.Month(), pt.Day(), endMinute/60, endMinute%60, 0, 0, Taipei)
				start := time.Date(bt.Year(), bt.Month(), bt.Day(), startMinute/60, startMinute%60, 0, 0, Taipei)
				b.GapBefore = p.unobservedMinutes(pt, end, market, time.Time{}) ||
					b.unobservedMinutes(start, bt, marketAt(b.Date), time.Time{})
				for _, d := range tradingDates {
					if p.Date < d && d < b.Date {
						b.GapBefore = true
						break
					}
				}
			}
		}
		previous[b.Session] = *b
	}
}

// Exchange call auction accepts orders without trades from 13:25 until the
// official closing print (13:30, or the published delayed close at 13:33).
// Do not manufacture candles for this interval or mistake it for a disconnection.
func (b Bar) unobservedMinutes(from, to time.Time, market string, closing time.Time) bool {
	if !to.After(from) {
		return false
	}
	if b.Source != "official" || !listedMarket(market) || b.Session != "regular" {
		return true
	}
	f, t, c := from.In(Taipei), to.In(Taipei), closing.In(Taipei)
	day := f.Format(time.DateOnly)
	if day != t.Format(time.DateOnly) {
		return true
	}
	if until := b.VerifiedUntil; until != nil && day == b.Date && day == until.In(Taipei).Format(time.DateOnly) && f.Hour() >= 9 {
		// This bound only certifies absent minutes before the call auction.
		limit := time.Date(f.Year(), f.Month(), f.Day(), continuousCloseMinute/60, continuousCloseMinute%60, 0, 0, Taipei)
		if until.Before(limit) {
			limit = *until
		}
		if !t.After(limit) {
			return false
		}
		if limit.After(f) {
			f = limit.In(Taipei)
		}
	}
	if closing.IsZero() {
		return true
	}
	fm, tm, cm := f.Hour()*60+f.Minute(), t.Hour()*60+t.Minute(), c.Hour()*60+c.Minute()
	return !(fm >= 13*60+25 && tm <= cm && (cm == 13*60+30 || cm == 13*60+33))
}

func Session(t time.Time, market string) string {
	t = t.In(Taipei)
	m := t.Hour()*60 + t.Minute()
	if market != "emerging" && m >= 14*60 {
		return "afterhours"
	}
	return "regular"
}
func ValidInterval(n int) bool { return n == 1 || n == 5 || n == 10 || n == 15 || n == 30 || n == 60 }
func Bucket(t time.Time, n int, session string) time.Time {
	t = t.In(Taipei)
	base := time.Date(t.Year(), t.Month(), t.Day(), 9, 0, 0, 0, Taipei)
	if session == "afterhours" {
		base = time.Date(t.Year(), t.Month(), t.Day(), 14, 30, 0, 0, Taipei)
	}
	offset := int(t.Sub(base) / time.Minute)
	if offset < 0 {
		return t.Truncate(time.Minute)
	}
	return base.Add(time.Duration(offset/n*n) * time.Minute)
}

// Aggregate never combines sources within one bar. The caller selects one source
// for each trading date before this step. Observed OHLC never uses daily extrema.
func Aggregate(rows []Bar, n int, now time.Time) []Bar {
	return AggregateMarket(rows, n, now, "twse")
}
func AggregateMarket(rows []Bar, n int, now time.Time, market string) []Bar {
	bars := aggregateMarket(rows, n, now, func(string) string { return market }, false)
	setBarChanges(bars)
	return bars
}

// AggregateContinuousMarket uses the continuous session for listed stocks and
// preserves the original schedule for emerging stocks and after-hours bars.
func AggregateContinuousMarket(rows []Bar, n int, now time.Time, marketAt func(string) string, tradingDates []string) []Bar {
	bars := aggregateMarket(rows, n, now, marketAt, true)
	// A flat quote with a known zero cumulative-volume delta observes the
	// minute for gap detection, but does not contribute a traded price.
	markHistoryGaps(bars, tradingDates, marketAt, true)
	pendingGap := make(map[string]bool)
	printed := bars[:0]
	for _, bar := range bars {
		if bar.onlyQuotes {
			pendingGap[bar.Session] = pendingGap[bar.Session] || bar.GapBefore || bar.Missing
			continue
		}
		bar.GapBefore = bar.GapBefore || pendingGap[bar.Session]
		delete(pendingGap, bar.Session)
		printed = append(printed, bar)
	}
	setBarChanges(printed)
	return printed
}

func aggregateMarket(rows []Bar, n int, now time.Time, marketAt func(string) string, continuous bool) []Bar {
	if !ValidInterval(n) {
		return []Bar{}
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Start.Before(rows[j].Start) })
	out := []Bar{}
	var last time.Time
	ends := map[string]time.Time{}
	for _, r := range rows {
		t := r.Start.In(Taipei)
		market := marketAt(r.Date)
		key := t.Format("2006-01-02") + r.Session
		if continuous && r.Session == "regular" && listedMarket(market) {
			ends[key] = time.Date(t.Year(), t.Month(), t.Day(), continuousCloseMinute/60, continuousCloseMinute%60, 0, 0, Taipei)
			continue
		}
		h, m := 13, 31
		if market == "emerging" {
			h, m = 15, 1
		}
		if r.Session == "afterhours" {
			h, m = 14, 31
		}
		end := time.Date(t.Year(), t.Month(), t.Day(), h, m, 0, 0, Taipei)
		if r.Start.Add(time.Minute).After(end) {
			end = r.Start.Add(time.Minute)
		}
		if end.After(ends[key]) {
			ends[key] = end
		}
	}
	finish := func() {
		if len(out) > 0 {
			b := &out[len(out)-1]
			closing := ends[b.Date+b.Session].Add(-time.Minute)
			if !b.Forming && b.unobservedMinutes(last.Add(time.Minute), b.End, marketAt(b.Date), closing) {
				b.Missing = true
			}
		}
	}
	for _, r := range rows {
		observedAt := r.Start
		market := marketAt(r.Date)
		listedSession := continuous && r.Session == "regular" && listedMarket(market)
		if listedSession && !r.Start.Before(ends[r.Date+r.Session]) {
			continue
		}
		r.onlyQuotes = listedSession && r.Source == "sampled" && !r.Missing && r.Volume != nil && *r.Volume == 0 &&
			r.Open == r.High && r.High == r.Low && r.Low == r.Close
		start := Bucket(r.Start, n, r.Session)
		if len(out) == 0 || !out[len(out)-1].Start.Equal(start) || out[len(out)-1].Source != r.Source || out[len(out)-1].Session != r.Session {
			finish()
			r.Start = start
			r.End = start.Add(time.Duration(n) * time.Minute)
			if end := ends[start.Format("2006-01-02")+r.Session]; end.Before(r.End) {
				r.End = end
			}
			closing := ends[r.Date+r.Session].Add(-time.Minute)
			r.Missing = r.Missing || r.unobservedMinutes(start, observedAt, market, closing) || r.Volume == nil
			r.Forming = r.Source == "sampled" && now.Before(r.End)
			out = append(out, r)
		} else {
			b := &out[len(out)-1]
			if !r.onlyQuotes {
				if b.onlyQuotes {
					b.Open, b.High, b.Low = r.Open, r.High, r.Low
					b.onlyQuotes = false
				} else {
					b.High = math.Max(b.High, r.High)
					b.Low = math.Min(b.Low, r.Low)
				}
				b.Close, b.Average = r.Close, r.Average
			}
			closing := ends[b.Date+b.Session].Add(-time.Minute)
			b.Missing = b.Missing || r.Missing || r.unobservedMinutes(last.Add(time.Minute), r.Start, market, closing)
			b.Revision = max(b.Revision, r.Revision)
			b.Observations += r.Observations
			if b.Volume != nil && r.Volume != nil {
				v := *b.Volume + *r.Volume
				b.Volume = &v
			} else {
				b.Volume = nil
				b.Missing = true
			}
		}
		last = observedAt
	}
	finish()
	return out
}

func setBarChanges(bars []Bar) {
	for i := 1; i < len(bars); i++ {
		if bars[i-1].Close > 0 {
			v := bars[i].Close - bars[i-1].Close
			p := v / bars[i-1].Close * 100
			bars[i].Change = &v
			bars[i].ChangeRate = &p
		}
	}
}
func OfficialBar(r map[string]any, market string, revision int64) (Bar, bool) {
	date := provider.S(r, "date")
	if len(date) > 10 {
		date = date[:10]
	}
	minute := provider.S(r, "minute")
	if !strings.Contains(minute, "-") {
		minute = date + " " + minute
	}
	t, e := ParseTime(minute)
	o, h, l, c := provider.N(r, "open"), provider.N(r, "high"), provider.N(r, "low"), provider.N(r, "close")
	if e != nil || o == nil || h == nil || l == nil || c == nil || *c <= 0 || *h < *l {
		return Bar{}, false
	}
	return Bar{Start: t, End: t.Add(time.Minute), Date: date, Session: Session(t, market), Open: *o, High: *h, Low: *l, Close: *c, Volume: Shares(provider.N(r, "volume"), market), Source: "official", Revision: revision}, true
}
