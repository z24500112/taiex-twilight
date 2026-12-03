package marketdata

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
)

var Taipei = time.FixedZone("Asia/Taipei", 8*3600)
var monthPattern = regexp.MustCompile(`^20\d{2}(0[1-9]|1[0-2])$`)

const Version = "market-v3-activity"

type Bar struct {
	Product            string    `json:"product"`
	Contract           string    `json:"contract"`
	Date               string    `json:"trading_date"`
	Session            string    `json:"session"`
	Start              time.Time `json:"start"`
	End                time.Time `json:"end"`
	Open               *float64  `json:"open"`
	High               *float64  `json:"high"`
	Low                *float64  `json:"low"`
	Close              *float64  `json:"close"`
	Volume             *float64  `json:"volume"`
	Amount             *float64  `json:"market_amount,omitempty"`
	MarketVolume       *float64  `json:"market_volume,omitempty"`
	MarketVolumeSource string    `json:"market_volume_source,omitempty"`
	MarketAmountSource string    `json:"market_amount_source,omitempty"`
	ActivityMissing    []string  `json:"activity_missing,omitempty"`
	Change             *float64  `json:"change,omitempty"`
	Settlement         *float64  `json:"settlement,omitempty"`
	OpenInterest       *float64  `json:"open_interest,omitempty"`
	Source             string    `json:"source"`
	Missing            []string  `json:"missing"`
	Forming            bool      `json:"forming"`
	Rollover           bool      `json:"rollover"`
	Revision           int64     `json:"revision"`
}

func ptr(v float64) *float64 { return &v }
func Valid(b Bar) bool {
	return b.Open != nil && b.High != nil && b.Low != nil && b.Close != nil && *b.Low > 0 && *b.High >= *b.Low && *b.Open >= *b.Low && *b.Open <= *b.High && *b.Close >= *b.Low && *b.Close <= *b.High
}
func ParseID(id string) (product, contract string, ok bool) {
	switch id {
	case "IDX:TAIEX":
		return "TAIEX", "", true
	case "IDX:TPEX":
		return "TPEX", "", true
	case "FUT:TX:NEAR":
		return "TX", "NEAR", true
	}
	if strings.HasPrefix(id, "FUT:TX:") {
		c := strings.TrimPrefix(id, "FUT:TX:")
		return "TX", c, monthPattern.MatchString(c)
	}
	return "", "", false
}
func Day(s string) time.Time { t, _ := time.ParseInLocation("2006-01-02", s, Taipei); return t }

type Calendar map[string]bool

func (c Calendar) Next(d time.Time) (time.Time, bool) {
	for n := 1; n <= 25; n++ {
		v := d.AddDate(0, 0, n)
		if c[v.Format("2006-01-02")] {
			return v, true
		}
	}
	return time.Time{}, false
}
func (c Calendar) Previous(d time.Time) (time.Time, bool) {
	for n := 1; n <= 25; n++ {
		v := d.AddDate(0, 0, -n)
		if c[v.Format("2006-01-02")] {
			return v, true
		}
	}
	return time.Time{}, false
}

// Physical night start must itself be a trading day. Saturday morning belongs
// to Friday's session, whose trading date is Monday (or the next holiday-adjusted day).
func (c Calendar) Session(t time.Time, product string) (date, session string, anchor, end time.Time, ok bool) {
	t = t.In(Taipei)
	d := Day(t.Format("2006-01-02"))
	m := t.Hour()*60 + t.Minute()
	if product != "TX" {
		if c[d.Format("2006-01-02")] && m >= 540 && m <= 810 {
			return d.Format("2006-01-02"), "day", d.Add(9 * time.Hour), d.Add(810 * time.Minute), true
		}
		return
	}
	if m >= 525 && m <= 825 && c[d.Format("2006-01-02")] {
		return d.Format("2006-01-02"), "day", d.Add(525 * time.Minute), d.Add(825 * time.Minute), true
	}
	n := d
	// A published closing match can be stamped exactly 05:00. The coverage
	// grid still ends at 05:00, so this admits real prints without requiring one.
	if m < 300 || t.Equal(d.Add(5*time.Hour)) {
		n = d.AddDate(0, 0, -1)
	} else if m < 900 {
		return
	}
	if !c[n.Format("2006-01-02")] || c[n.Format("2006-01-02")+":night_closed"] {
		return
	}
	next, yes := c.Next(n)
	if !yes {
		return
	}
	return next.Format("2006-01-02"), "night", n.Add(15 * time.Hour), n.AddDate(0, 0, 1).Add(5 * time.Hour), true
}

func (c Calendar) ContractSession(t time.Time, product, contract string) (date, session string, anchor, end time.Time, ok bool) {
	date, session, anchor, end, ok = c.Session(t, product)
	if !ok || product != "TX" {
		return
	}
	expiry := c.ContractExpiry(contract)
	if !expiry.IsZero() {
		if date > expiry.Format("2006-01-02") {
			ok = false
			return
		}
		if date == expiry.Format("2006-01-02") && session == "day" {
			end = expiry.Add(13*time.Hour + 30*time.Minute)
			if t.After(end) {
				ok = false
			}
		}
	}
	return
}
func (c Calendar) ContractExpiry(contract string) time.Time {
	for key := range c {
		if strings.HasPrefix(key, "expiry:"+contract+":") {
			return Day(strings.TrimPrefix(key, "expiry:"+contract+":"))
		}
	}
	return Expiry(contract, c)
}

// Historical expiries from final-settlement records override the published
// third-Wednesday/next-business-day contract rule for not-yet-settled months.
func Expiry(month string, c Calendar) time.Time {
	if !monthPattern.MatchString(month) {
		return time.Time{}
	}
	d, _ := time.ParseInLocation("200601", month, Taipei)
	d = d.AddDate(0, 0, (int(time.Wednesday)-int(d.Weekday())+7)%7+14)
	if c[d.Format("2006-01-02")] {
		return d
	}
	v, _ := c.Next(d)
	return v
}
func Near(date string, expiries map[string]string) string {
	months := []string{}
	for m, e := range expiries {
		if e >= date {
			months = append(months, m)
		}
	}
	sort.Strings(months)
	if len(months) > 0 {
		return months[0]
	}
	return ""
}
func Merge(a, b Bar) Bar {
	a.End = b.End
	if a.High != nil && b.High != nil {
		a.High = ptr(math.Max(*a.High, *b.High))
	}
	if a.Low != nil && b.Low != nil {
		a.Low = ptr(math.Min(*a.Low, *b.Low))
	}
	a.Close = b.Close
	if a.Volume != nil && b.Volume != nil {
		a.Volume = ptr(*a.Volume + *b.Volume)
	} else {
		a.Volume = nil
	}
	a.Missing = append(a.Missing, b.Missing...)
	a.MarketVolume = sumKnown(a.MarketVolume, b.MarketVolume)
	a.Amount = sumKnown(a.Amount, b.Amount)
	a.MarketVolumeSource = combinedSource(a.MarketVolumeSource, b.MarketVolumeSource)
	a.MarketAmountSource = combinedSource(a.MarketAmountSource, b.MarketAmountSource)
	a.ActivityMissing = append(a.ActivityMissing, b.ActivityMissing...)
	a.Forming = a.Forming || b.Forming
	if b.Source == "sampled" {
		a.Source = "sampled"
	}
	if b.Revision > a.Revision {
		a.Revision = b.Revision
	}
	if b.Settlement != nil {
		a.Settlement = b.Settlement
	}
	if b.OpenInterest != nil {
		a.OpenInterest = b.OpenInterest
	}
	return a
}

// Aggregation keys include actual session anchor, trade date and contract.
// Missing minutes remain explicit; no forward-filled price or volume is created.
func Aggregate(rows []Bar, minutes int, c Calendar, now time.Time) []Bar {
	if minutes < 1 {
		minutes = 1
	}
	out := []Bar{}
	lastKey := ""
	var prev time.Time
	finishBucket := func() {
		if len(out) > 0 && !prev.IsZero() && prev.Add(time.Minute).Before(out[len(out)-1].End) && now.After(out[len(out)-1].End) {
			out[len(out)-1].Missing = append(out[len(out)-1].Missing, "區間尾端缺少分鐘資料")
			invalidateActivity(&out[len(out)-1])
		}
	}
	for _, b := range rows {
		_, _, anchor, end, ok := c.ContractSession(b.Start, b.Product, b.Contract)
		if !ok {
			continue
		}
		offset := int(b.Start.Sub(anchor) / time.Minute)
		bucket := offset / minutes
		start := anchor.Add(time.Duration(bucket*minutes) * time.Minute)
		finish := start.Add(time.Duration(minutes) * time.Minute)
		if finish.After(end) {
			finish = end
		}
		if !finish.After(start) {
			finish = start.Add(time.Minute)
		}
		key := fmt.Sprintf("%s/%s/%s/%s/%d", b.Product, b.Contract, b.Date, anchor.Format(time.RFC3339), bucket)
		gap := !prev.IsZero() && b.Start.Sub(prev) > time.Minute
		if key != lastKey {
			finishBucket()
			b.Start = start
			b.End = finish
			b.Forming = now.Before(finish)
			if offset%minutes != 0 {
				b.Missing = append(b.Missing, "區間開頭缺少分鐘資料")
				invalidateActivity(&b)
			}
			out = append(out, b)
		} else {
			if gap {
				b.Missing = append(b.Missing, "區間含缺少的分鐘")
				invalidateActivity(&b)
			}
			out[len(out)-1] = Merge(out[len(out)-1], b)
			out[len(out)-1].End = finish
			out[len(out)-1].Forming = now.Before(finish)
		}
		prev = b.Start
		if key != lastKey {
			prev = anchor.Add(time.Duration(offset) * time.Minute)
		}
		lastKey = key
	}
	finishBucket()
	return out
}
func DailyCombined(rows []Bar, calendars ...Calendar) []Bar {
	out := []Bar{}
	for _, b := range rows {
		if len(out) > 0 {
			a := &out[len(out)-1]
			if a.Date == b.Date && a.Contract == b.Contract && a.Product == b.Product {
				*a = Merge(*a, b)
				a.Session = "all"
				continue
			}
		}
		out = append(out, b)
	}
	for i := range out {
		if out[i].Product == "TX" && out[i].Session != "all" {
			if len(calendars) > 0 && out[i].Session == "day" {
				prior, ok := calendars[0].Previous(Day(out[i].Date))
				if ok && calendars[0][prior.Format("2006-01-02")+":night_closed"] {
					continue
				}
			}
			out[i].Missing = append(out[i].Missing, "缺少日盤或夜盤資料")
		}
	}
	return out
}
