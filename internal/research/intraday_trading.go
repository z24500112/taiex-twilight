package research

import (
	"fmt"
	"sort"
	"strings"
)

// research-v19: a short or swing strategy's condition that reads 盤中價
// fields is judged at its time on the day, every other field from the trading
// day before, and its order fills at the next minute with a trade.

// strategyLatestTime is the latest time a strategy's 盤中價 condition may be
// judged at: its order fills at the 13:30 close at the latest.
const strategyLatestTime = "13:25"

// conditionAt is the time a condition reading 盤中價 fields is judged at,
// the latest of their times; "" for one that reads none (the close).
func conditionAt(c Condition) string {
	at := ""
	var walk func(Condition)
	walk = func(c Condition) {
		for _, o := range []Operand{c.Left, c.Right} {
			if o.Field != "" && intradayField(o.Field) && o.At > at {
				at = o.At
			}
		}
		for _, ch := range c.Children {
			walk(ch)
		}
	}
	walk(c)
	return at
}

// intradayTimed: from research-v19 a condition with 盤中價 fields is the
// day's, judged at its time, not at the close.
func (p *Portfolio) intradayTimed(c *Condition) bool {
	return p.IntradayConditions && c != nil && conditionAt(*c) != ""
}

// validateIntraday checks a strategy's 盤中價 fields: short and swing
// strategies alone, at a time from 09:01 to 13:25, not in the sort.
func (d Definition) validateIntraday() error {
	uses := false
	var check func(Condition) error
	check = func(c Condition) error {
		for _, o := range []Operand{c.Left, c.Right} {
			if o.Field == "" || !intradayField(o.Field) {
				continue
			}
			uses = true
			if o.At == IntradayLatest || o.At > strategyLatestTime {
				f, _ := FieldByID(o.Field)
				return fmt.Errorf("策略的%s須選 09:01～13:25 的時間點，在下一分鐘成交", f.Name)
			}
		}
		for _, ch := range c.Children {
			if e := check(ch); e != nil {
				return e
			}
		}
		return nil
	}
	for _, set := range d.ConditionSets() {
		conditions := []Condition{set.Entry, set.Exit}
		for _, rc := range set.positionConditions() {
			conditions = append(conditions, rc.Condition)
		}
		for _, c := range conditions {
			if e := intradayFieldsNow(c, false); e != nil {
				return e
			}
			if e := check(c); e != nil {
				return e
			}
		}
	}
	if d.Sort.Field != "" && intradayField(d.Sort.Field) {
		return fmt.Errorf("排序欄位不能是盤中價欄位：同一時間的進場依前一交易日的排序值")
	}
	if uses && d.Type == "intraday" {
		return fmt.Errorf("當沖策略不能使用盤中價欄位；當沖已用分鐘 K 判斷")
	}
	return nil
}

// strategyIntraday is what a strategy's 盤中價 conditions read: the
// operands, with a position condition's price at its time, and the times
// orders are decided at.
type strategyIntraday struct {
	operands []Operand
	times    []string
}

func intradayOfStrategy(sets []ResolvedSet) *strategyIntraday {
	out := &strategyIntraday{}
	addOperand := func(o Operand) {
		for _, have := range out.operands {
			if have == o {
				return
			}
		}
		out.operands = append(out.operands, o)
	}
	addTime := func(at string) {
		for _, have := range out.times {
			if have == at {
				return
			}
		}
		out.times = append(out.times, at)
	}
	for _, set := range sets {
		conditions := []Condition{set.Entry, set.Exit}
		position := len(conditions)
		for _, rc := range set.positionConditions() {
			conditions = append(conditions, rc.Condition)
		}
		for k, c := range conditions {
			at := conditionAt(c)
			if at == "" {
				continue
			}
			addTime(at)
			for _, o := range intradayOperands(c, Operand{}) {
				addOperand(o)
			}
			if k >= position {
				// 持有報酬率 at the time reads the price then.
				addOperand(Operand{Field: "intraday_price", At: at})
			}
		}
	}
	if len(out.times) == 0 {
		return nil
	}
	sort.Strings(out.times)
	return out
}

// TimedResult is a set's entry or exit condition judged at its time on a
// day (research-v19), with the entry's sort value of the day before.
type TimedResult struct {
	Set    int          `json:"set"`
	Kind   string       `json:"kind"`
	At     string       `json:"at"`
	Result *Explanation `json:"result"`
	Rank   *float64     `json:"rank,omitempty"`
	// RankNoBase: no rank for want of nothing but a growth of revenue that
	// cannot be worked out (operandNoBase).
	RankNoBase bool `json:"rank_no_base,omitempty"`
	// NoTrade: no value because the stock had not traded by its time.
	NoTrade bool `json:"no_trade,omitempty"`
}

func (b Bar) timed(k int, kind string) *TimedResult {
	for i := range b.Timed {
		if b.Timed[i].Set == k && b.Timed[i].Kind == kind {
			return &b.Timed[i]
		}
	}
	return nil
}

// intradayReasonKey holds why a 盤中價 value of a day is unknown, beside it.
func intradayReasonKey(key string) string { return key + "#reason" }

// noTradeBefore: some 盤中價 value c reads is unknown because the stock had
// not traded by its time; a real order could not have been decided either.
func noTradeBefore(c Condition, values map[string]any) bool {
	for _, o := range intradayOperands(c, Operand{}) {
		if reason, _ := values[intradayReasonKey(operandKey(o))].(string); strings.Contains(reason, "前沒有成交") {
			return true
		}
	}
	return false
}

// intradayDayValues are the 盤中價 values a day's bar holds, keyed as the
// operands read them.
func intradayDayValues(b Bar) map[string]any {
	out := map[string]any{}
	for k, v := range b.Values {
		if strings.Contains(k, "@") {
			out[k] = v
		}
	}
	return out
}

// timedOrder is an order decided at a time of the day.
type timedOrder struct {
	at    string
	order Order
}

// intradayPhase decides and fills the day's 盤中價 orders in time order,
// after the open's: sales first at a time, then new entries by set and sort
// value, then adds. A stock bought today is not judged for a sale today.
func (p *Portfolio) intradayPhase(d Definition, inputs map[string]Input, indices map[string]int, date string, s *Step) {
	sets := p.sets(d)
	orders := []timedOrder{}
	symbols := make([]string, 0, len(indices))
	for symbol := range indices {
		symbols = append(symbols, symbol)
	}
	sort.Strings(symbols)
	for _, symbol := range symbols {
		bars := inputs[symbol].Daily
		i := indices[symbol]
		b := bars[i]
		if b.Gap || b.Close <= 0 || !hasMarket(d, b.Market) {
			continue
		}
		if pos, held := p.Positions[symbol]; held {
			if pos.EntryDate == date {
				continue
			}
			k := min(max(pos.Set, 0), len(sets)-1)
			set := sets[k]
			label := setLabel(sets, k)
			if p.intradayTimed(&set.Exit) {
				r := b.timed(k, "exit")
				if r != nil && r.Result != nil && r.Result.Result == nil && r.Result.NoBase && !r.NoTrade {
					s.Diagnostics = append(s.Diagnostics, noBase(b, date+"T"+r.At, "exit"))
				} else if r == nil || r.Result == nil || r.Result.Result == nil {
					if !p.intradayUnknown(d, bars, i, r != nil && r.NoTrade, label+"出場條件", s) {
						return
					}
				} else if *r.Result.Result {
					orders = append(orders, timedOrder{r.At, Order{Symbol: symbol, Sell: true, Signal: date + "T" + r.At, Reason: "出場條件", Evidence: *r.Result, Set: k}})
					continue
				}
			}
			sold := false
			for _, rc := range set.riskConditions() {
				if !p.intradayTimed(&rc.Condition) {
					continue
				}
				x, decided, ok := p.intradayPosition(d, rc.Condition, rc.Reason, bars, i, pos, s)
				if !ok {
					return
				}
				if decided && *x.Result {
					orders = append(orders, timedOrder{conditionAt(rc.Condition), Order{Symbol: symbol, Sell: true, Signal: date + "T" + conditionAt(rc.Condition), Reason: rc.Reason, Evidence: x, Set: k}})
					sold = true
					break
				}
			}
			if sold {
				continue
			}
			if pos.HoldPending && p.intradayTimed(set.HoldIf) {
				x, decided, ok := p.intradayPosition(d, *set.HoldIf, "續抱條件", bars, i, pos, s)
				if !ok {
					return
				}
				pos.HoldPending = false
				if decided && *x.Result {
					pos.Extended = true
				} else if decided {
					at := conditionAt(*set.HoldIf)
					orders = append(orders, timedOrder{at, Order{Symbol: symbol, Sell: true, Signal: date + "T" + at, Reason: "持有期限", Evidence: x, Set: k}})
				}
				p.Positions[symbol] = pos
			}
			if p.intradayTimed(set.AddIf) && pos.Adds < set.MaxAdds {
				x, decided, ok := p.intradayPosition(d, *set.AddIf, "加碼條件", bars, i, pos, s)
				if !ok {
					return
				}
				if decided && *x.Result {
					at := conditionAt(*set.AddIf)
					// Adds at a time go by the sort value of the day before.
					rank := 0.
					if i > 0 && bars[i-1].Rank != nil {
						rank = *bars[i-1].Rank
					}
					orders = append(orders, timedOrder{at, Order{Symbol: symbol, Add: true, Signal: date + "T" + at, Reason: "加碼條件", Budget: d.Allocation * set.AddRatio, Rank: rank, Evidence: x, Set: k}})
				}
			}
			continue
		}
		if p.ScreenedPool && !b.Pool {
			continue
		}
		for k, set := range sets {
			if !p.intradayTimed(&set.Entry) {
				continue
			}
			r := b.timed(k, "entry")
			if r == nil || r.Result == nil || r.Result.Result == nil {
				if r != nil && r.NoTrade {
					continue
				}
				if p.suspensionWindow(d, bars, i, entryWindowMark, set.Entry, Condition{Left: d.Sort}) {
					s.Diagnostics = append(s.Diagnostics, p.window(b, "entry", "計算範圍不足，當天不進場"))
					break
				}
				if r != nil && r.Result != nil && r.Result.NoBase {
					s.Diagnostics = append(s.Diagnostics, noBase(b, date+"T"+r.At, "entry"))
					break
				}
				p.Failed = true
				reason := "盤中進場條件缺少快照結果"
				if r != nil && r.Result != nil {
					reason = r.Result.Reason
				}
				s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date + "T" + set.entryAt(), "unknown_condition", setLabel(sets, k) + reason})
				return
			}
			if !*r.Result.Result {
				continue
			}
			if r.Rank == nil {
				if p.suspensionWindow(d, bars, i, entryWindowMark, set.Entry, Condition{Left: d.Sort}) {
					s.Diagnostics = append(s.Diagnostics, p.window(b, "entry", "排序值無法計算，當天不進場"))
					break
				}
				if r.RankNoBase {
					s.Diagnostics = append(s.Diagnostics, noBase(b, date+"T"+r.At, "entry"))
					break
				}
				p.Failed = true
				s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date + "T" + r.At, "unknown_rank", "排序值缺漏"})
				return
			}
			reason := "入場條件"
			if len(sets) > 1 {
				reason = set.Name + "入場條件"
			}
			orders = append(orders, timedOrder{r.At, Order{Symbol: symbol, Signal: date + "T" + r.At, Reason: reason, Budget: d.Allocation, Rank: *r.Rank, Evidence: *r.Result, Set: k}})
			break
		}
	}
	sort.SliceStable(orders, func(i, j int) bool {
		a, b := orders[i], orders[j]
		if a.at != b.at {
			return a.at < b.at
		}
		x, y := a.order, b.order
		if x.Sell != y.Sell {
			return x.Sell
		}
		if !x.Sell && x.Add != y.Add {
			return !x.Add
		}
		if !x.Sell && !x.Add && x.Set != y.Set {
			return x.Set < y.Set
		}
		if x.Rank != y.Rank {
			if d.Descending {
				return x.Rank > y.Rank
			}
			return x.Rank < y.Rank
		}
		return x.Symbol < y.Symbol
	})
	sold := map[string]bool{}
	for _, t := range orders {
		o := t.order
		if !o.Sell && sold[o.Symbol] {
			continue
		}
		bars := inputs[o.Symbol].Daily
		i := indices[o.Symbol]
		b := bars[i]
		fill := b.Fills[t.at]
		if fill.Missing != "" {
			p.Failed = true
			s.Diagnostics = append(s.Diagnostics, Diagnostic{o.Symbol, date + "T" + t.at, "minute_gap", "盤中成交需要的官方分鐘資料不完整：" + fill.Missing})
			return
		}
		if fill.Price <= 0 {
			s.Diagnostics = append(s.Diagnostics, Diagnostic{o.Symbol, date + "T" + t.at, "intraday_no_trade", o.Reason + "成立，但到收盤都沒有成交，不買賣"})
			continue
		}
		if !o.Sell {
			// Budgets are a share of the equity when the order is decided.
			o.Budget *= p.Equity()
		}
		at := Bar{Symbol: o.Symbol, Date: date, Key: date + "T" + fill.Minute, Kind: b.Kind, Market: b.Market, Open: fill.Price, Volume: fill.Volume, Values: b.Values}
		previous := number(b.Values["previous_volume"])
		if i > 0 {
			previous = bars[i-1].Volume
		}
		if p.execute(d, at, previous, o, s) && o.Sell {
			sold[o.Symbol] = true
		}
	}
}

// entryAt is the time a set's entry is judged at, for a message.
func (s ResolvedSet) entryAt() string { return conditionAt(s.Entry) }

// intradayUnknown handles a 盤中價 exit without a value: a stock that had not
// traded by its time is not judged today; one in a suspension's window
// neither; any other stops the backtest. ok is false when it stopped.
func (p *Portfolio) intradayUnknown(d Definition, bars []Bar, i int, noTrade bool, what string, s *Step) bool {
	b := bars[i]
	if noTrade {
		s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Date, "intraday_no_trade", what + "的時間前沒有成交，當天不判斷"})
		return true
	}
	if p.suspensionWindow(d, bars, i, exitWindowMark) {
		s.Diagnostics = append(s.Diagnostics, p.window(b, "exit", "計算範圍不足，盤中條件當天不判斷"))
		return true
	}
	p.Failed = true
	s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Date, "unknown_exit", what + "含缺漏；不能把未知當作不成立"})
	return false
}

// intradayPosition judges a held stock by a 盤中價 condition on its
// position at the condition's time: the trading days before, the last with
// the day's 盤中價 values, and 持有報酬率 at the price then. decided is false
// when the condition has no value for a reason that does not stop the
// backtest; ok is false when it stopped.
func (p *Portfolio) intradayPosition(d Definition, c Condition, reason string, bars []Bar, i int, pos Position, s *Step) (x Explanation, decided, ok bool) {
	b := bars[i]
	at := conditionAt(c)
	price, known := num(b.Values[intradayKeyOf(Operand{Field: "intraday_price", At: at})])
	if !known || price <= 0 {
		return x, false, p.intradayUnknown(d, bars, i, noTradeBefore(Condition{Left: Operand{Field: "intraday_price", At: at}}, b.Values), reason, s)
	}
	view, j := intradayView(bars[:i+1], b.Date, intradayDayValues(b), nil)
	if j < 0 || len(view) == 0 {
		return x, false, p.intradayUnknown(d, bars, i, false, reason, s)
	}
	last := view[j]
	last.Close = price // 進場後最高收盤回落 against the price then
	view[j] = last
	r := (pos.Shares*price + pos.Income - pos.Cost) / pos.Cost
	view = positionView(d, []Condition{c}, view, j, pos, r)
	x = Evaluate(c, view, len(view)-1)
	if x.Result != nil {
		return x, true, true
	}
	if x.NoBase {
		return x, false, true
	}
	return x, false, p.intradayUnknown(d, bars, i, noTradeBefore(c, b.Values), reason, s)
}

// judgeIntraday judges the sets' 盤中價 entries and exits of bars[i]'s day:
// on the bars before it, the last of them holding the day's 盤中價 values
// (values, with why the unknown are). The bar before is swapped in place
// for the judgement and put back, so long histories are not copied.
func judgeIntraday(d Definition, sets []ResolvedSet, bars []Bar, i int, values map[string]any, info map[string]ChipFieldInfo) []TimedResult {
	reasons := map[string]any{}
	for key, inf := range info {
		reasons[intradayReasonKey(key)] = inf.Reason
	}
	var view []Bar
	j := i - 1
	if j >= 0 {
		saved := bars[j]
		merged := saved
		merged.Values = make(map[string]any, len(saved.Values)+len(values))
		for k, v := range saved.Values {
			merged.Values[k] = v
		}
		for k, v := range values {
			merged.Values[k] = v
		}
		merged.FieldInfo = make(map[string]ChipFieldInfo, len(saved.FieldInfo)+len(info))
		for k, v := range saved.FieldInfo {
			merged.FieldInfo[k] = v
		}
		for k, v := range info {
			merged.FieldInfo[k] = v
		}
		bars[j] = merged
		defer func() { bars[j] = saved }()
		view = bars[:i]
	} else {
		view, j = intradayView(nil, bars[i].Date, values, info)
	}
	out := []TimedResult{}
	for k, set := range sets {
		for _, c := range []struct {
			kind string
			cond Condition
		}{{"entry", set.Entry}, {"exit", set.Exit}} {
			at := conditionAt(c.cond)
			if at == "" {
				continue
			}
			x := Evaluate(c.cond, view, j)
			r := TimedResult{Set: k, Kind: c.kind, At: at, Result: &x}
			if x.Result == nil && noTradeBefore(c.cond, reasons) {
				r.NoTrade = true
			}
			if c.kind == "entry" {
				if rank, ok := num(Value(view, j, d.Sort)); ok {
					r.Rank = &rank
				} else {
					r.RankNoBase = operandNoBase(view, j, d.Sort)
				}
			}
			out = append(out, r)
		}
	}
	return out
}
