// Package disposition follows the exchanges' 處置 rules for the stocks one
// attention announcement away from disposition: which of the counting routes
// the next business day would complete, what the next day's close and volume
// would need to be for an announcement that counts, and the chips around it.
//
// The rules are the TWSE and TPEx 公布或通知注意交易資訊暨處置作業要點 as
// amended 115/08/03 (in force 115/08/10). A security is placed under
// disposition on the day its attention announcements reach one of:
//   - 第一款 on three consecutive business days;
//   - any of 第一款 to 第八款 on five consecutive business days, on six of the
//     last ten, or on twelve of the last thirty.
//
// 第九款 to 第十三款 never count; a 第十三款 (當日沖銷) day within the counting
// window stretches a 連續三／連續五 disposition from five business days to seven.
package disposition

import "math"

// Route names: the ways a disposition is reached.
const (
	RouteFirst3   = "first3"   // 第一款連續三日
	RouteRun5     = "run5"     // 第一～八款連續五日
	RouteTen6     = "ten6"     // 最近十日內有六日
	RouteThirty12 = "thirty12" // 最近三十日內有十二日
)

var RouteNames = map[string]string{
	RouteFirst3:   "第一款連續三日",
	RouteRun5:     "連續五日",
	RouteTen6:     "十日內六日",
	RouteThirty12: "三十日內十二日",
}

// Day is one business day of a stock's attention record.
type Day struct {
	Counted  bool // one of 第一款 to 第八款
	First    bool // 第一款
	Clause13 bool
}

// Status is a stock's counts at the close of a business day.
type Status struct {
	FirstRun, CountedRun int // consecutive days ending that day
	In10, In30           int // counted days among the last 10 and 30
}

// Count reads the counts at the close of day i of days (business days in
// order, the stock's record on each). Days before from are left out: they
// were used by an earlier disposition.
func Count(days []Day, i, from int) Status {
	var s Status
	for j := i; j >= from && j >= 0 && days[j].First; j-- {
		s.FirstRun++
	}
	for j := i; j >= from && j >= 0 && days[j].Counted; j-- {
		s.CountedRun++
	}
	for j := i; j >= from && j >= 0 && j > i-30; j-- {
		if days[j].Counted {
			s.In30++
			if j > i-10 {
				s.In10++
			}
		}
	}
	return s
}

// Triggered lists the routes a day's counts reach.
func Triggered(s Status) []string {
	var out []string
	if s.FirstRun >= 3 {
		out = append(out, RouteFirst3)
	}
	if s.CountedRun >= 5 {
		out = append(out, RouteRun5)
	}
	if s.In10 >= 6 {
		out = append(out, RouteTen6)
	}
	if s.In30 >= 12 {
		out = append(out, RouteThirty12)
	}
	return out
}

// Next lists the routes one more counted announcement on the business day
// after day i would complete, and whether that announcement has to be a
// 第一款 one (only the first route is in reach). It is empty when the next
// day cannot complete any.
func Next(days []Day, i, from int) (routes []string, needsFirst bool) {
	with := append(append([]Day(nil), days[:i+1]...), Day{Counted: true, First: true})
	firstOnly := Triggered(Count(with, i+1, from))
	with[i+1].First = false
	any := Triggered(Count(with, i+1, from))
	if len(firstOnly) == 0 {
		return nil, false
	}
	return firstOnly, len(any) == 0
}

// Rules are a market's 第四條 thresholds used here (percent unless noted).
type Rules struct {
	// 第一款: six-day cumulative change, or the lower change with the
	// six-day 起迄 spread in TWD; and the gap over the market and the category.
	First, FirstLow, FirstSpread, Gap float64
	// FirstGap is the gap 第一款 needs where it is not that of the others.
	FirstGap float64
	// ThirdLots is the volume in lots under which 第三款 does not apply.
	ThirdLots float64
	// CategoryByPE: the gap over the category is not asked of a stock whose
	// P/E is negative or 60 and more.
	CategoryByPE bool
	// The six-day change 第三、四、七款 need, with the turnover of 第四款.
	Six, Turnover float64
	// 第七款: the previous day's 券資比 and the 融資／融券 use.
	ShortMargin, MarginUse, ShortUse float64
	// 第二款: 起迄 change over 30, 60 and 90 business days.
	Long [3]float64
	// 第一款 does not apply under this close (TWSE: 5 元); 0 none.
	FirstMinClose float64
}

var Markets = map[string]Rules{
	"twse": {First: 32, FirstLow: 25, FirstSpread: 50, Gap: 20, Six: 25, Turnover: 10, ShortMargin: 20, MarginUse: 25, ShortUse: 15, Long: [3]float64{100, 130, 160}, FirstMinClose: 5},
	"tpex": {First: 30, FirstLow: 23, FirstSpread: 40, Gap: 20, Six: 27, Turnover: 5, ShortMargin: 10, MarginUse: 20, ShortUse: 10, Long: [3]float64{100, 140, 160}},
}

// Rules2026From is the last business day whose next one is judged by the rules
// of 115/12/18. 第一款 needs 35 % and 30 % over the market and the category (it
// was 32 or 30 %, and 20), and the lower change with a 起迄 spread is gone
// (TWSE's 詳細數據及除外情形 of 115/12/17). TPEx amended all of its own to agree
// with the TWSE's: its news names 第一款 alone, and its lists show the rest. From
// 12-18 to 12-28 the lowest turnover of a 第四款 was 10.43 % (5.02 before), the
// lowest six-day change of a 第三 or 第四款 25.84 % (27.03) and the lowest 60-day
// change of a 第二款 135.65 % (140.41).
const Rules2026From = "2026-12-17"

// RulesAfter are a market's rules on the business day after day, with what the
// lists showed all along and v1 and v2 do not have: a P/E below 0 or of 60 and
// more needs no gap over the category, and 第三款 needs 500 lots (300 on the TPEx
// until 115/12/18).
func RulesAfter(market, day string) Rules {
	r := Markets[market]
	r.ThirdLots = 500
	if day >= Rules2026From {
		r = Markets["twse"]
		r.First, r.FirstLow, r.FirstSpread, r.FirstGap = 35, 0, 0, 30
		r.ThirdLots = 500
	} else if market == "tpex" {
		r.ThirdLots = 300
	}
	r.CategoryByPE = true
	return r
}

// LongDays are the 第二款 windows.
var LongDays = [3]int{30, 60, 90}

// DailyPercent is a day's change as the exchanges add it up for the
// six-day cumulative change: the percent against the reference price, cut
// (not rounded) to two decimals. 力特 3051 on 2026-12-09..11: 32.76%,
// 38.32% and 32.84% as announced.
func DailyPercent(close, change float64) float64 {
	ref := close - change
	if ref <= 0 {
		return 0
	}
	return math.Trunc(change/ref*10000) / 100
}

// Tick is the price step at a price: stocks and ETFs differ.
func Tick(price float64, etf bool) float64 {
	if etf {
		if price < 50 {
			return 0.01
		}
		return 0.05
	}
	switch {
	case price < 10:
		return 0.01
	case price < 50:
		return 0.05
	case price < 100:
		return 0.1
	case price < 500:
		return 0.5
	case price < 1000:
		return 1
	}
	return 5
}

func round(v float64) float64 { return math.Round(v*10000) / 10000 }

// Limits are the next day's limit prices from the reference: ten percent,
// cut to a valid price inward.
func Limits(ref float64, etf bool) (up, down float64) {
	up = ref * 1.1
	t := Tick(up, etf)
	up = round(math.Floor(round(up/t)) * t)
	down = ref * 0.9
	t = Tick(down, etf)
	down = round(math.Ceil(round(down/t)) * t)
	return
}

// PriceFor is the nearest valid next-day close whose cut daily percent is
// past need: above it when up, below its negative when down. ok is false
// beyond the limit prices.
func PriceFor(ref, need float64, up, etf bool) (price float64, ok bool) {
	limitUp, limitDown := Limits(ref, etf)
	if up {
		p := ref * (1 + need/100)
		if p < limitDown {
			p = limitDown
		}
		t := Tick(p, etf)
		p = round(math.Ceil(round(p/t)) * t)
		for i := 0; i < 50 && DailyPercent(p, p-ref) <= need; i++ {
			p = round(p + Tick(p, etf))
		}
		return p, p <= limitUp
	}
	p := ref * (1 + need/100)
	if p > limitUp {
		p = limitUp
	}
	t := Tick(p, etf)
	p = round(math.Floor(round(p/t)) * t)
	for i := 0; i < 50 && p > 0 && DailyPercent(p, p-ref) >= need; i++ {
		p = round(p - Tick(p, etf))
	}
	return p, p >= limitDown && p > 0
}

// Compress keeps a stock's own business days: a day it did not trade, and
// had no announcement on, neither counts nor breaks a run (the rules'
// 順延 for a suspension; 4174 on 2026-11-13 and 8047 on 2025-10-14 were
// disposed of across one). index maps each day of days to its place in
// the kept days, or to the kept day before it (-1 before any).
func Compress(days []Day, traded []bool) (kept []Day, index []int) {
	index = make([]int, len(days))
	for i, d := range days {
		if traded[i] || d.Counted || d.First || d.Clause13 {
			kept = append(kept, d)
		}
		index[i] = len(kept) - 1
	}
	return kept, index
}
