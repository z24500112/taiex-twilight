package research

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
	"twstock/internal/shareaction"
)

type Position struct {
	Symbol     string  `json:"symbol"`
	Shares     float64 `json:"shares"`
	Cost       float64 `json:"cost"`
	EntryPrice float64 `json:"entry_price"`
	EntryDate  string  `json:"entry_date"`
	EntryKey   string  `json:"entry_key"`
	SignalKey  string  `json:"signal_key"`
	Days       int     `json:"days"`
	LastPrice  float64 `json:"last_price"`
	EntryFee   float64 `json:"entry_fee"`
	Income     float64 `json:"income"`
	// Set is the condition set the stock entered by; it leaves by that set.
	Set int `json:"set,omitempty"`
	// PeakClose is the highest close since the purchase, its price the
	// first (research-v14): 進場後最高收盤回落 reads it.
	PeakClose float64 `json:"peak_close,omitempty"`
	// Adds counts the purchases after the first; Extended: its hold
	// condition kept it past its hold days (research-v16).
	Adds     int  `json:"adds,omitempty"`
	Extended bool `json:"extended,omitempty"`
	// HoldPending: its hold days ended at a close and its hold condition
	// reads 盤中價 fields: the next day decides at its time (research-v19).
	HoldPending bool `json:"hold_pending,omitempty"`
}
type Order struct {
	Symbol   string      `json:"symbol"`
	Sell     bool        `json:"sell"`
	Signal   string      `json:"signal"`
	Reason   string      `json:"reason"`
	Budget   float64     `json:"budget"`
	Rank     float64     `json:"rank"`
	Evidence Explanation `json:"evidence"`
	// Set is the condition set a purchase enters by (research-v13).
	Set int `json:"set,omitempty"`
	// Add: a purchase of a stock held, by its set's add condition.
	Add bool `json:"add,omitempty"`
}
type Receivable struct {
	Symbol string  `json:"symbol"`
	Date   string  `json:"date"`
	Amount float64 `json:"amount"`
}
type Portfolio struct {
	Cash        float64             `json:"cash"`
	Positions   map[string]Position `json:"positions"`
	Pending     map[string]Order    `json:"pending"`
	Receivables []Receivable        `json:"receivables"`
	Peak        float64             `json:"peak"`
	Fees        float64             `json:"fees"`
	Failed      bool                `json:"failed"`
	Last        string              `json:"last"`
	// SuspensionWindows: research-v9 goes on past a condition a trading
	// suspension leaves without a value (suspensionWindow).
	SuspensionWindows bool `json:"suspension_windows,omitempty"`
	// UntradedDays: research-v10 counts a day without regular-session
	// trades as a suspended one (untraded).
	UntradedDays bool `json:"untraded_days,omitempty"`
	// CorporateActions: research-v11 applies a held stock's stock dividend,
	// par-value change and cash capital reduction (corporateAction).
	CorporateActions bool `json:"corporate_actions,omitempty"`
	// CorporateTerms: research-v23 applies them on the terms of their day
	// (applyAction).
	CorporateTerms bool `json:"corporate_terms,omitempty"`
	// ConditionSets: research-v13 trades by all of the strategy's condition
	// sets (sets).
	ConditionSets bool `json:"condition_sets,omitempty"`
	// ExitConditions: research-v14 sells a held stock when its set's
	// take-profit or stop-loss condition holds (riskExit).
	ExitConditions bool `json:"exit_conditions,omitempty"`
	// ScreenedPool: research-v15 tries a stock for entry only on a day its
	// strategy's 快速選股 template selected it (Bar.Pool).
	ScreenedPool bool `json:"screened_pool,omitempty"`
	// DelistingDays: research-v17 takes a stock's delisting day, a day
	// without a price, for the end of its trading rather than missing data.
	DelistingDays bool `json:"delisting_days,omitempty"`
	// HoldAndAdd: research-v16 keeps a stock past its hold days while its
	// set's hold condition holds, and adds to it when its add condition does.
	HoldAndAdd bool `json:"hold_and_add,omitempty"`
	// IntradayConditions: research-v19 judges a condition with 盤中價
	// fields at its time of the day and fills the next minute (intradayPhase).
	IntradayConditions bool `json:"intraday_conditions,omitempty"`
}
type Trade struct {
	Symbol   string      `json:"symbol"`
	Side     string      `json:"side"`
	Key      string      `json:"key"`
	Signal   string      `json:"signal"`
	Shares   float64     `json:"shares"`
	Price    float64     `json:"price"`
	Fee      float64     `json:"fee"`
	Tax      float64     `json:"tax"`
	Profit   *float64    `json:"profit"`
	HeldDays int         `json:"held_days"`
	Reason   string      `json:"reason"`
	Evidence Explanation `json:"evidence"`
	// Set is the condition set the position entered by.
	Set int `json:"set,omitempty"`
	// Add: a purchase adding to a stock held; Extended: a sale of a stock
	// kept past its hold days (research-v16).
	Add      bool `json:"add,omitempty"`
	Extended bool `json:"extended,omitempty"`
}
type Diagnostic struct {
	Symbol  string `json:"symbol"`
	Key     string `json:"key"`
	Code    string `json:"code"`
	Message string `json:"message"`
}
type Equity struct {
	Date      string  `json:"date"`
	Equity    float64 `json:"equity"`
	Cash      float64 `json:"cash"`
	Drawdown  float64 `json:"drawdown"`
	Positions int     `json:"positions"`
}
type Step struct {
	Equity      Equity       `json:"equity"`
	Trades      []Trade      `json:"trades"`
	Diagnostics []Diagnostic `json:"diagnostics"`
}

func NewPortfolio(d Definition) Portfolio {
	return Portfolio{Cash: d.InitialCash, Peak: d.InitialCash, Positions: map[string]Position{}, Pending: map[string]Order{}, Receivables: []Receivable{}}
}

// Equity is the cash, the positions at their last prices and the cash to
// come. The positions are summed in symbol order: a map's order changes from
// run to run, and with it the last bits of a sum, which a purchase's budget
// could carry to a share count.
func (p Portfolio) Equity() float64 {
	v := p.Cash
	symbols := make([]string, 0, len(p.Positions))
	for symbol := range p.Positions {
		symbols = append(symbols, symbol)
	}
	sort.Strings(symbols)
	for _, symbol := range symbols {
		x := p.Positions[symbol]
		v += x.Shares * x.LastPrice
	}
	for _, x := range p.Receivables {
		v += x.Amount
	}
	return v
}
func Tick(price float64, kind string) float64 {
	if kind == "etf" {
		if price < 50 {
			return .01
		}
		return .05
	}
	switch {
	case price < 10:
		return .01
	case price < 50:
		return .05
	case price < 100:
		return .1
	case price < 500:
		return .5
	case price < 1000:
		return 1
	default:
		return 5
	}
}
func Tax(kind, date string, intraday, eligible bool) (float64, error) {
	if kind == "equity_etf" && date >= "2017-01-01" && date <= "2026-12-31" {
		return .001, nil
	}
	if kind == "bond_etf" && date >= "2017-01-01" && date <= "2026-12-31" {
		return 0, nil
	}
	if kind == "etf" {
		return 0, fmt.Errorf("ETF 稅別需有標的分類證據")
	}
	if kind != "stock" {
		return 0, fmt.Errorf("未知證券稅別")
	}
	if intraday {
		if !eligible {
			return 0, fmt.Errorf("缺當沖資格證據")
		}
		if date >= "2017-04-28" && date <= "2027-12-31" {
			return .0015, nil
		}
		return 0, fmt.Errorf("當沖稅率不在已驗證生效期間")
	}
	return .003, nil
}
func (d Definition) fee(amount float64) float64 {
	return math.Max(d.MinimumFee, math.Round(amount*d.Commission))
}
func (p *Portfolio) execute(d Definition, b Bar, previousVolume float64, o Order, step *Step) bool {
	reject := func(code, msg string) bool {
		step.Diagnostics = append(step.Diagnostics, Diagnostic{b.Symbol, b.Key, code, msg})
		return false
	}
	if b.Open <= 0 || b.Volume <= 0 || b.Gap || b.Values["suspended"] == true || b.Values["terminated"] == true {
		return reject("not_tradable", "停牌、無成交或行情不完整")
	}
	if !hasMarket(d, b.Market) {
		return reject("market_ineligible", "此日期的市場不在回測股票池內")
	}
	up, uok := num(b.Values["limit_up"])
	down, dok := num(b.Values["limit_down"])
	if !uok || !dok {
		return reject("missing_limits", "缺少當日有效漲跌停價")
	}
	if (!o.Sell && up > 0 && b.Open >= up) || (o.Sell && down > 0 && b.Open <= down) {
		return reject("price_limit", "保守模型：漲停不買進、跌停不賣出")
	}
	factor := 1 + d.Slippage
	if o.Sell {
		factor = 1 - d.Slippage
	}
	price := b.Open * factor
	tick := Tick(price, b.Kind)
	if o.Sell {
		price = math.Floor(price/tick+1e-8) * tick
	} else {
		price = math.Ceil(price/tick-1e-8) * tick
	}
	price = math.Round(price*100) / 100
	if (up > 0 && price > up) || (down > 0 && price < down) {
		return reject("slippage_limit", "滑價後超過有效價格限制")
	}
	cap := math.Floor(previousVolume*d.Participation/1000) * 1000
	if o.Sell {
		pos, ok := p.Positions[b.Symbol]
		if !ok {
			return true
		}
		if cap < pos.Shares {
			return reject("liquidity", "前一期已知成交量不足以平倉；不假設全部成交")
		}
		taxKind := b.Kind
		if b.Kind == "etf" {
			taxKind = text(b.Values["tax_classification"])
		}
		rate, e := Tax(taxKind, b.Date, d.Type == "intraday", b.Values["daytrade_eligible"] == true)
		if e != nil {
			return reject("tax_unknown", e.Error())
		}
		amount := pos.Shares * price
		fee := d.fee(amount)
		tax := math.Round(amount * rate)
		profit := amount - fee - tax - pos.Cost + pos.Income
		p.Cash += amount - fee - tax
		p.Fees += fee + tax
		step.Trades = append(step.Trades, Trade{Symbol: b.Symbol, Side: "sell", Key: b.Key, Signal: o.Signal, Shares: pos.Shares, Price: price, Fee: fee, Tax: tax, Profit: &profit, HeldDays: pos.Days, Reason: o.Reason, Evidence: o.Evidence, Set: pos.Set, Extended: pos.Extended})
		delete(p.Positions, b.Symbol)
		return true
	}
	held, holding := p.Positions[b.Symbol]
	if holding != o.Add {
		// A new entry for a stock held, or an add for one sold since.
		return true
	}
	if !holding && len(p.Positions) >= d.MaxPositions {
		return reject("position_limit", "已達持股檔數上限")
	}
	if d.Type == "intraday" && b.Values["daytrade_eligible"] != true {
		return reject("not_daytrade_eligible", "沒有當日可當沖資格證據")
	}
	budget := math.Min(o.Budget, p.Cash)
	shares := math.Min(cap, math.Floor((budget-d.MinimumFee)/(price*(1+d.Commission))/1000)*1000)
	if shares < 1000 {
		if o.Add {
			return reject("cash_or_volume", "加碼：資金或前一期量能不足一張")
		}
		return reject("cash_or_volume", "資金或前一期量能不足一張")
	}
	amount := shares * price
	fee := d.fee(amount)
	if amount+fee > p.Cash {
		return reject("cash", "資金不足")
	}
	p.Cash -= amount + fee
	p.Fees += fee
	if holding {
		// An add: the shares and cost sum up, the price is their average.
		held.EntryPrice = (held.EntryPrice*held.Shares + price*shares) / (held.Shares + shares)
		held.Shares += shares
		held.Cost += amount + fee
		held.EntryFee += fee
		held.Adds++
		p.Positions[b.Symbol] = held
		step.Trades = append(step.Trades, Trade{Symbol: b.Symbol, Side: "buy", Key: b.Key, Signal: o.Signal, Shares: shares, Price: price, Fee: fee, Reason: o.Reason, Evidence: o.Evidence, Set: o.Set, Add: true})
		return true
	}
	bought := Position{Symbol: b.Symbol, Shares: shares, Cost: amount + fee, EntryPrice: price, EntryDate: b.Date, EntryKey: b.Key, SignalKey: o.Signal, LastPrice: price, EntryFee: fee, Set: o.Set}
	if p.ExitConditions {
		bought.PeakClose = price
	}
	p.Positions[b.Symbol] = bought
	step.Trades = append(step.Trades, Trade{Symbol: b.Symbol, Side: "buy", Key: b.Key, Signal: o.Signal, Shares: shares, Price: price, Fee: fee, Reason: o.Reason, Evidence: o.Evidence, Set: o.Set})
	return true
}
func orderedOrders(p *Portfolio, d Definition) []Order {
	out := []Order{}
	for _, o := range p.Pending {
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Sell != b.Sell {
			return a.Sell
		}
		// Purchases: new entries before adds (research-v16), and among new
		// entries an earlier condition set first (research-v13).
		if !a.Sell && a.Add != b.Add {
			return !a.Add
		}
		if !a.Sell && !a.Add && a.Set != b.Set {
			return a.Set < b.Set
		}
		if a.Rank != b.Rank {
			if d.Descending {
				return a.Rank > b.Rank
			}
			return a.Rank < b.Rank
		}
		return a.Symbol < b.Symbol
	})
	return out
}
func (p *Portfolio) events(date string, inputs map[string]Input, s *Step) {
	remain := []Receivable{}
	for _, r := range p.Receivables {
		if r.Date <= date {
			p.Cash += r.Amount
		} else {
			remain = append(remain, r)
		}
	}
	p.Receivables = remain
	for symbol, pos := range p.Positions {
		events := inputs[symbol].Events
		if p.CorporateActions {
			// A cash dividend counts the shares held before a stock dividend
			// of the same day.
			events = append([]Event(nil), events...)
			sort.SliceStable(events, func(i, j int) bool { return events[i].Kind == "dividend" && events[j].Kind != "dividend" })
		}
		for _, e := range events {
			if !p.due(e, date) {
				continue
			}
			if e.Block != "" && p.CorporateActions {
				adjusted, cash, receivable, note, block := corporateAction(pos, e, inputs[symbol].Daily, date, p.CorporateTerms)
				if block == "" {
					pos = adjusted
					p.Cash += cash
					if receivable.Amount > 0 {
						receivable.Symbol = symbol
						p.Receivables = append(p.Receivables, receivable)
					}
					p.Positions[symbol] = pos
					s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "corporate_action_applied", note})
					continue
				}
				e.Block = block
			}
			if e.Block != "" {
				s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "corporate_action", e.Block})
				p.Failed = true
				continue
			}
			switch e.Kind {
			case "dividend":
				amount := pos.Shares * e.Cash
				if e.PayDate <= date {
					p.Cash += amount
				} else {
					p.Receivables = append(p.Receivables, Receivable{symbol, e.PayDate, amount})
				}
				pos.Income += amount
			case "split":
				shares := pos.Shares * e.Factor
				if math.Abs(shares-math.Round(shares)) > 1e-6 {
					p.Failed = true
					s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "fractional_action", "分割產生不足一股，缺現金替代規則"})
					continue
				}
				pos.Shares = shares
				pos.EntryPrice /= e.Factor
				pos.LastPrice /= e.Factor
				pos.PeakClose /= e.Factor
			}
			p.Positions[symbol] = pos
		}
	}
}
func (p *Portfolio) signal(d Definition, bars []Bar, i int, s *Step, allowEntry bool) {
	b := bars[i]
	pos, held := p.Positions[b.Symbol]
	sets := p.sets(d)
	if held {
		k := min(max(pos.Set, 0), len(sets)-1)
		set := sets[k]
		ex := Evaluate(set.Exit, bars, i)
		if r := b.setExit(k); r != nil {
			ex = *r
		}
		if p.intradayTimed(&set.Exit) {
			// A 盤中價 exit is the day's, judged at its time.
			ex = Explanation{Op: set.Exit.Op, Result: truth(false)}
		}
		if ex.Result == nil {
			switch {
			case p.suspensionWindow(d, bars, i, exitWindowMark, set.Exit):
				s.Diagnostics = append(s.Diagnostics, p.window(b, "exit", "計算範圍不足，出場條件暫不判斷；停損、停利與持有天數照常"))
			case ex.NoBase:
				s.Diagnostics = append(s.Diagnostics, noBase(b, b.Key, "exit"))
			default:
				p.Failed = true
				s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Key, "unknown_exit", setLabel(sets, k) + "出場條件含缺漏或暖機不足；不能把未知當作不出場"})
				return
			}
		}
		reason := "出場條件"
		exit := ex.Result != nil && *ex.Result
		r := (pos.Shares*b.Close + pos.Income - pos.Cost) / pos.Cost
		evidence := ex
		if p.ExitConditions {
			hit, why, x, ok := p.riskExit(d, set, bars, i, pos, r, s)
			if !ok {
				return
			}
			if hit {
				exit, reason, evidence = true, why, x
			}
		}
		if set.StopLoss > 0 && r <= -set.StopLoss {
			exit = true
			reason = "收盤確認停損"
		}
		if set.TakeProfit > 0 && r >= set.TakeProfit {
			exit = true
			reason = "收盤確認停利"
		}
		if d.Type != "intraday" && pos.Days >= set.HoldDays {
			if p.HoldAndAdd && set.HoldIf != nil {
				// research-v16: a hold condition that holds keeps the stock;
				// one without a value in a suspension's window does not. A
				// sale already decided keeps its reason.
				if !exit && p.intradayTimed(set.HoldIf) {
					// research-v19: the next day decides at the condition's time.
					pos.HoldPending = true
					p.Positions[b.Symbol] = pos
				} else if !exit {
					x, known, ok := p.positionCondition(d, *set.HoldIf, "續抱條件", bars, i, pos, r, s)
					if !ok {
						return
					}
					if known && *x.Result {
						if !pos.Extended {
							pos.Extended = true
							p.Positions[b.Symbol] = pos
						}
					} else {
						exit, reason = true, "持有期限"
					}
				}
			} else {
				exit = true
				reason = "持有期限"
			}
		}
		if exit {
			p.Pending[b.Symbol] = Order{Symbol: b.Symbol, Sell: true, Signal: b.Key, Reason: reason, Evidence: evidence, Set: k}
			return
		}
		// Kept: an add condition that holds buys more the next open.
		if p.HoldAndAdd && set.AddIf != nil && pos.Adds < set.MaxAdds && !p.intradayTimed(set.AddIf) {
			x, known, ok := p.positionCondition(d, *set.AddIf, "加碼條件", bars, i, pos, r, s)
			if !ok {
				return
			}
			if known && *x.Result {
				rank, _ := num(Value(bars, i, d.Sort))
				if b.Rank != nil {
					rank = *b.Rank
				}
				p.Pending[b.Symbol] = Order{Symbol: b.Symbol, Add: true, Signal: b.Key, Reason: "加碼條件", Budget: p.Equity() * d.Allocation * set.AddRatio, Rank: rank, Evidence: x, Set: k}
			}
		}
		return
	}
	if !allowEntry || p.ScreenedPool && !b.Pool {
		return
	}
	// The sets are tried in order; the first whose entry holds is the
	// stock's. One without a value decides as a single entry would: skipped
	// in a suspension's or listing's window, a stop otherwise.
	for k, set := range sets {
		if p.intradayTimed(&set.Entry) {
			// A 盤中價 entry is the day's, judged at its time.
			continue
		}
		entry := Evaluate(set.Entry, bars, i)
		if r := b.setEntry(k); r != nil {
			entry = *r
		}
		if entry.Result == nil {
			if p.suspensionWindow(d, bars, i, entryWindowMark, set.Entry, Condition{Left: d.Sort}) {
				s.Diagnostics = append(s.Diagnostics, p.window(b, "entry", "計算範圍不足，當天不進場"))
				return
			}
			if entry.NoBase {
				s.Diagnostics = append(s.Diagnostics, noBase(b, b.Key, "entry"))
				return
			}
			p.Failed = true
			s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Key, "unknown_condition", setLabel(sets, k) + entry.Reason})
			return
		}
		if !*entry.Result {
			continue
		}
		rank, ok := num(Value(bars, i, d.Sort))
		if b.Rank != nil {
			rank = *b.Rank
			ok = true
		}
		if !ok {
			if p.suspensionWindow(d, bars, i, entryWindowMark, set.Entry, Condition{Left: d.Sort}) {
				s.Diagnostics = append(s.Diagnostics, p.window(b, "entry", "排序值無法計算，當天不進場"))
				return
			}
			if b.Values[rankNoBaseMark] == true || operandNoBase(bars, i, d.Sort) {
				s.Diagnostics = append(s.Diagnostics, noBase(b, b.Key, "entry"))
				return
			}
			p.Failed = true
			s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Key, "unknown_rank", "排序值缺漏"})
			return
		}
		reason := "入場條件"
		if len(sets) > 1 {
			reason = set.Name + "入場條件"
		}
		p.Pending[b.Symbol] = Order{Symbol: b.Symbol, Signal: b.Key, Reason: reason, Budget: p.Equity() * d.Allocation, Rank: rank, Evidence: entry, Set: k}
		return
	}
}

// riskExit judges a held stock by its set's take-profit and stop-loss
// conditions (research-v14), its position's fields on the day's bar:
// 持有報酬率 r, 持有天數 and 進場後最高收盤回落. hit is a condition that holds,
// why its reason; ok is false when one without a value stopped the backtest.
// Without a value in a suspension's window a condition does not sell.
func (p *Portfolio) riskExit(d Definition, set ResolvedSet, bars []Bar, i int, pos Position, r float64, s *Step) (hit bool, why string, evidence Explanation, ok bool) {
	conditions := []riskCondition{}
	for _, rc := range set.riskConditions() {
		// A 盤中價 condition is the day's, judged at its time (research-v19).
		if !p.intradayTimed(&rc.Condition) {
			conditions = append(conditions, rc)
		}
	}
	if len(conditions) == 0 {
		return false, "", Explanation{}, true
	}
	all := []Condition{}
	for _, rc := range conditions {
		all = append(all, rc.Condition)
	}
	view := positionView(d, all, bars, i, pos, r)
	b := view[len(view)-1]
	for _, rc := range conditions {
		x := Evaluate(rc.Condition, view, len(view)-1)
		if x.Result == nil {
			if x.NoBase || p.suspensionWindow(d, bars, i, exitWindowMark, rc.Condition) {
				continue
			}
			p.Failed = true
			s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Key, "unknown_exit", rc.Reason + "含缺漏或暖機不足；不能把未知當作不出場"})
			return false, "", Explanation{}, false
		}
		if *x.Result && !hit {
			hit, why, evidence = true, rc.Reason, x
		}
	}
	return hit, why, evidence, true
}

// positionView is the bars to i the conditions read, as many as the
// longest reads back plus two, the last with the held position's fields:
// 持有報酬率 r, 持有天數 and 進場後最高收盤回落.
func positionView(d Definition, conditions []Condition, bars []Bar, i int, pos Position, r float64) []Bar {
	window := 2
	for _, c := range conditions {
		window = max(window, conditionWindow(d, c)+2)
	}
	from := max(0, i-window)
	view := append([]Bar(nil), bars[from:i+1]...)
	b := view[len(view)-1]
	values := make(map[string]any, len(b.Values)+3)
	for k, v := range b.Values {
		values[k] = v
	}
	drawdown := 0.
	if pos.PeakClose > 0 && b.Close > 0 {
		drawdown = (pos.PeakClose - b.Close) / pos.PeakClose
	}
	values["position_return"], values["position_days"], values["position_drawdown"] = r, float64(pos.Days), drawdown
	b.Values = values
	view[len(view)-1] = b
	return view
}

// positionCondition judges a held stock by one of its set's conditions on
// its position (research-v16): known is false when the condition has no
// value in a suspension's window; ok is false when one without a value
// outside such a window stopped the backtest.
func (p *Portfolio) positionCondition(d Definition, c Condition, reason string, bars []Bar, i int, pos Position, r float64, s *Step) (x Explanation, known, ok bool) {
	view := positionView(d, []Condition{c}, bars, i, pos, r)
	x = Evaluate(c, view, len(view)-1)
	if x.Result != nil {
		return x, true, true
	}
	if x.NoBase || p.suspensionWindow(d, bars, i, exitWindowMark, c) {
		return x, false, true
	}
	p.Failed = true
	b := bars[i]
	s.Diagnostics = append(s.Diagnostics, Diagnostic{b.Symbol, b.Key, "unknown_exit", reason + "含缺漏或暖機不足；不能把未知當作不成立"})
	return x, false, false
}

// sets are the condition sets a backtest trades by: from research-v13 all of
// the strategy's, before it the one pair with the strategy's settings.
func (p *Portfolio) sets(d Definition) []ResolvedSet {
	if p.ConditionSets {
		return d.ConditionSets()
	}
	return []ResolvedSet{{Name: "第 1 套", Entry: d.Entry, Exit: d.Exit, HoldDays: d.HoldDays, StopLoss: d.StopLoss, TakeProfit: d.TakeProfit}}
}

// setLabel names set k in a message when there are several.
func setLabel(sets []ResolvedSet, k int) string {
	if len(sets) < 2 {
		return ""
	}
	return sets[k].Name + "："
}

// suspensionWindow: on a daily backtest from research-v9, whether the bars
// the conditions read back to compute their values hold a day the stock was
// suspended. A condition without a value then neither stops the backtest
// nor counts as met: the stock is not entered that day, and a held one
// leaves only by its stop loss, take profit or holding period. Other gaps
// still stop it. A backtest's steps read one bar a day, so its snapshot
// marks the day (mark) from the stock's whole history.
func (p *Portfolio) suspensionWindow(d Definition, bars []Bar, i int, mark string, conditions ...Condition) bool {
	if !p.SuspensionWindows || d.Type == "intraday" {
		return false
	}
	return bars[i].Values[mark] == true || pausedWithin(bars, i, suspensionReach(d, conditions...), p.UntradedDays)
}

// window is the diagnostic of a condition without a value on a day a
// suspension, an untraded day or (research-v12) the stock's listing lies in
// its reach: listing_entry／listing_exit after a listing,
// suspension_entry／suspension_exit otherwise.
func (p *Portfolio) window(b Bar, side, text string) Diagnostic {
	if b.Values[unpublishedMark] == true {
		// 回測結果 shows a code it has no name for as it is.
		if side == "entry" {
			return Diagnostic{b.Symbol, b.Key, "估值未公布", "櫃買中心當天沒有公布本益比、股價淨值比與殖利率，條件不成立，當天不進場"}
		}
		return Diagnostic{b.Symbol, b.Key, "估值未公布（出場）", "櫃買中心當天沒有公布本益比、股價淨值比與殖利率，出場條件不成立；停損、停利與持有天數照常"}
	}
	if b.Values[brokerlessMark] == true {
		if side == "entry" {
			return Diagnostic{b.Symbol, b.Key, "主力資料缺漏", "計算期間內有來源沒有主力資料的日子，條件不成立，當天不進場"}
		}
		return Diagnostic{b.Symbol, b.Key, "主力資料缺漏（出場）", "計算期間內有來源沒有主力資料的日子，出場條件不成立；停損、停利與持有天數照常"}
	}
	if b.Values[banklessMark] == true {
		if side == "entry" {
			return Diagnostic{b.Symbol, b.Key, "八大行庫資料缺漏", "計算期間內有來源沒有八大行庫資料的日子，條件不成立，當天不進場"}
		}
		return Diagnostic{b.Symbol, b.Key, "八大行庫資料缺漏（出場）", "計算期間內有來源沒有八大行庫資料的日子，出場條件不成立；停損、停利與持有天數照常"}
	}
	if b.Values[listingWindowMark] == true {
		return Diagnostic{b.Symbol, b.Key, "listing_" + side, "上市後" + text}
	}
	return Diagnostic{b.Symbol, b.Key, "suspension_" + side, p.pauses() + "後" + text}
}

// noBase is the diagnostic of a condition without a value because a growth of
// revenue cannot be worked out: it does not hold (Explanation.NoBase).
func noBase(b Bar, key, side string) Diagnostic {
	if side == "entry" {
		return Diagnostic{b.Symbol, key, "營收成長率無法計算", growthAbsent + "，條件不成立，當天不進場"}
	}
	return Diagnostic{b.Symbol, key, "營收成長率無法計算（出場）", growthAbsent + "，出場條件不成立；停損、停利與持有天數照常"}
}

// listedAt: whether bars begin at the stock's listing, within a week of its
// listing date; a stock listed before the range begins at the warm-up.
func listedAt(listed string, bars []Bar) bool {
	if listed == "" || len(bars) == 0 {
		return false
	}
	l, e1 := time.Parse("2006-01-02", listed)
	f, e2 := time.Parse("2006-01-02", bars[0].Date)
	return e1 == nil && e2 == nil && !f.Before(l) && f.Sub(l) <= 7*24*time.Hour
}

// pauses names the days a backtest goes on past.
func (p *Portfolio) pauses() string {
	if p.UntradedDays {
		return "停牌或一般交易時段無成交"
	}
	return "停牌"
}

// untraded: a day the stock traded only odd lots, a price row without a
// regular-session price and not a confirmed day without trades.
func untraded(b Bar) bool {
	return b.Gap && !b.MissingPriceRow && b.Volume > 0
}

// The marks a backtest's snapshot leaves on a day whose entry (with the sort
// value) or exit conditions read back over a suspended day.
const (
	entryWindowMark   = "suspension_entry_window"
	exitWindowMark    = "suspension_exit_window"
	listingWindowMark = "listing_window"
	// pausedMark is on a day of the whole history (markPauses), not in the
	// snapshot.
	pausedMark = "paused"
	// unpublishedMark is on a day without a published 本益比, 股價淨值比 and
	// 殖利率 of the stock (applyOfficialChips), if the strategy reads one.
	unpublishedMark = "valuation_unpublished"
	// brokerlessMark is on a day the source has no 主力 of the stock
	// (applyOfficialChips), if the strategy reads it; in a snapshot, on a day
	// whose conditions read back over one.
	brokerlessMark = "broker_none"
	// banklessMark is the same of 八大行庫淨買賣超, which is added up from the
	// same branch reports (user, 2026-12-31).
	banklessMark = "bank_none"
	// rankNoBaseMark is on a snapshot's day whose sort value is a growth of
	// revenue that cannot be worked out (operandNoBase).
	rankNoBaseMark = "rank_no_base"
)

// suspensionReach is how far back to look for a suspension: twice the
// conditions' reach, as an indicator restarts its warm-up after the gap,
// and at least 40 bars.
func suspensionReach(d Definition, conditions ...Condition) int {
	n := 0
	for _, c := range conditions {
		n = max(n, conditionWindow(d, c))
	}
	return max(2*n, 40)
}

// pausedWithin: a suspended day, one without a published 本益比, a 主力 or the
// 八大行庫, or with untradedDays an untraded one, among the n bars to bars[i].
func pausedWithin(bars []Bar, i, n int, untradedDays bool) bool {
	for j := i; j >= 0 && j > i-n; j-- {
		if bars[j].Values["suspended"] == true || bars[j].Values[pausedMark] == true || bars[j].Values[unpublishedMark] == true || bars[j].Values[brokerlessMark] == true || bars[j].Values[banklessMark] == true || untradedDays && untraded(bars[j]) {
			return true
		}
	}
	return false
}

// markedWithin: a day with the mark among the n bars to bars[i].
func markedWithin(bars []Bar, i, n int, mark string) bool {
	for j := i; j >= 0 && j > i-n; j-- {
		if bars[j].Values[mark] == true {
			return true
		}
	}
	return false
}

// conditionWindow is how many bars a condition reads back, its indicators'
// warm-up included.
func conditionWindow(d Definition, c Condition) int {
	n := 0
	operand := func(o Operand, extra int) {
		if o.Field == "" {
			return
		}
		f, _ := FieldByID(o.Field)
		w := f.Warmup
		if o.Period > 0 {
			w = max(w, o.Period)
		}
		if o.Field == "boll_bull_horn" || o.Field == "boll_bear_horn" {
			w = 21 + d.HornLookback
		}
		if o.Window > 0 {
			w += o.Window - 1
		}
		n = max(n, w+o.Lag+extra+1)
	}
	var visit func(Condition, int)
	visit = func(c Condition, extra int) {
		if c.Op == "count" || c.Op == "consecutive" {
			extra += c.Window - 1
		}
		operand(c.Left, extra)
		operand(c.Right, extra)
		for _, child := range c.Children {
			visit(child, extra)
		}
	}
	visit(c, 0)
	return n
}

func finish(p *Portfolio, date string, s *Step) {
	eq := p.Equity()
	p.Peak = math.Max(p.Peak, eq)
	s.Equity = Equity{date, eq, p.Cash, eq/p.Peak - 1, len(p.Positions)}
	p.Last = date
}
func DailyStep(p *Portfolio, d Definition, inputs map[string]Input, date string) Step {
	s := Step{Trades: []Trade{}, Diagnostics: []Diagnostic{}}
	p.events(date, inputs, &s)
	if p.Failed {
		finish(p, date, &s)
		return s
	}
	indices := map[string]int{}
	for symbol, in := range inputs {
		i := sort.Search(len(in.Daily), func(i int) bool { return in.Daily[i].Date >= date })
		if i < len(in.Daily) && in.Daily[i].Date == date {
			indices[symbol] = i
			b := in.Daily[i]
			if p.DelistingDays && b.Values["terminated"] == true {
				// A held stock can no longer be sold: it stays at its last
				// close to the end of the backtest.
				if _, held := p.Positions[symbol]; held && (i == 0 || in.Daily[i-1].Values["terminated"] != true) {
					s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "delisted_held", "終止上市：之後無法賣出，持股以最後收盤價計算到回測結束"})
				}
			} else if b.Gap && b.Values["suspended"] != true && hasMarket(d, b.Market) {
				if p.UntradedDays && untraded(b) {
					s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "untraded_day", "一般交易時段無成交（只有零股），當天不交易"})
				} else if p.CorporateTerms && !b.MissingPriceRow {
					// The day's row says that nothing traded.
					s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "untraded_day", "當天沒有成交，不交易"})
				} else {
					p.Failed = true
					s.Diagnostics = append(s.Diagnostics, Diagnostic{symbol, date, "daily_gap", "市場交易日缺有效行情且沒有停牌證據；停止而不縮短區間"})
				}
			}
		}
	}
	if p.Failed {
		finish(p, date, &s)
		return s
	}
	for _, o := range orderedOrders(p, d) {
		in, ok := inputs[o.Symbol]
		i, has := indices[o.Symbol]
		if !ok || !has {
			if !o.Sell {
				delete(p.Pending, o.Symbol)
			}
			continue
		}
		b := in.Daily[i]
		prev := number(b.Values["previous_volume"])
		if i > 0 {
			prev = in.Daily[i-1].Volume
		}
		done := p.execute(d, b, prev, o, &s)
		if done || !o.Sell {
			delete(p.Pending, o.Symbol)
		}
	}
	if p.IntradayConditions {
		// research-v19: the day's 盤中價 orders, in time order.
		p.intradayPhase(d, inputs, indices, date, &s)
		if p.Failed {
			finish(p, date, &s)
			return s
		}
	}
	keys := []string{}
	for symbol := range indices {
		keys = append(keys, symbol)
	}
	sort.Strings(keys)
	for _, symbol := range keys {
		in := inputs[symbol]
		i := indices[symbol]
		b := in.Daily[i]
		if pos, ok := p.Positions[symbol]; ok {
			pos.Days++
			if b.Close > 0 {
				pos.LastPrice = b.Close
				if p.ExitConditions {
					pos.PeakClose = math.Max(pos.PeakClose, b.Close)
				}
			}
			p.Positions[symbol] = pos
		}
		if b.Close > 0 && !b.Gap && hasMarket(d, b.Market) {
			p.signal(d, in.Daily, i, &s, true)
		}
	}
	finish(p, date, &s)
	return s
}
func clockKey(s string) string {
	if len(s) >= 16 {
		return s[11:16]
	}
	return ""
}
func hasMarket(d Definition, m string) bool {
	for _, v := range d.Markets {
		if v == m {
			return true
		}
	}
	return false
}
func DiagnosticText(d Diagnostic) string {
	return strings.Join([]string{d.Key, d.Symbol, d.Code, d.Message}, " · ")
}

// due: whether an event applies on the trading day date. From research-v11
// an event whose date the market was closed on (a typhoon day) applies on
// the first trading day after it: an event after the last day stepped, up to
// date. Before, only an event of the day applies.
func (p *Portfolio) due(e Event, date string) bool {
	if !p.CorporateActions {
		return e.Date == date
	}
	return e.Date <= date && e.Date > p.Last
}

// parValue is the par value the stock dividend and cash capital reduction
// formulas take, from research-v23 where the event does not tell another
// (parValues). A stock whose par differs fails their checks.
const parValue = 10.0

// corporateAction applies a held stock's stock dividend, par-value change or
// cash capital reduction from its evidence (research-v11), each checked
// against the exchange's prices. It returns the position, the cash paid now
// and later, a note, or why the action cannot be applied.
func corporateAction(pos Position, e Event, bars []Bar, date string, terms bool) (Position, float64, Receivable, string, string) {
	pos, cash, receivable, note, block := applyAction(pos, e, bars, date, terms)
	if block == "" && e.Date != date {
		note += "（" + e.Date + " 停市，順延至 " + date + "）"
	}
	return pos, cash, receivable, note, block
}

// applyAction is corporateAction on the trading day date, the action's date
// or, when the market was closed that day, the first one after it. terms are
// those of research-v23: the day's par value, new shares offered for cash
// beside a stock dividend, any split the prices tell, and a reduction that
// covers losses.
func applyAction(pos Position, e Event, bars []Bar, date string, terms bool) (Position, float64, Receivable, string, string) {
	ev, _ := e.Evidence.(map[string]any)
	none := Receivable{}
	par := parValue
	if terms && e.Par > 0 {
		par = e.Par
	}
	// The day's bar (a backtest step reads only that day's), and the last
	// valid close before it, which the position carries.
	i := sort.Search(len(bars), func(i int) bool { return bars[i].Date >= date })
	previous := pos.LastPrice
	switch e.Kind {
	case "stock_dividend":
		stock := number(ev["StockEarningsDistribution"]) + number(ev["StockStatutorySurplus"])
		cash := 0.
		if text(ev["CashExDividendTradingDate"]) == e.Date {
			cash = number(ev["CashEarningsDistribution"]) + number(ev["CashStatutorySurplus"])
		}
		ratio := stock / par
		if i >= len(bars) || bars[i].Date != date || previous <= 0 || ratio <= 0 {
			return pos, 0, none, "", "配股缺除權日行情或前一交易日收盤價，無法驗證配股比例"
		}
		up, uok := num(bars[i].Values["limit_up"])
		down, dok := num(bars[i].Values["limit_down"])
		if !uok || !dok || up <= 0 || down <= 0 {
			return pos, 0, none, "", "配股缺除權日漲跌停價，無法驗證配股比例"
		}
		reference, expected := (up+down)/2, (previous-cash)/(1+ratio)
		if terms && number(ev["CashIncreaseSubscriptionRate"]) > 0 {
			// New shares offered for cash the same day lower the day's
			// reference price and limit down, but the exchange counts the
			// limit up without them: that one tells the stock dividend.
			reference = up / 1.1
		}
		if math.Abs(reference-expected) > .01*expected {
			return pos, 0, none, "", fmt.Sprintf("配股比例無法以除權參考價驗證：每股配 %.4f 元、面額 %g 元推得參考價 %.2f，交易所漲跌停中點 %.2f", stock, par, expected, reference)
		}
		exact := pos.Shares * ratio
		added := math.Floor(exact + 1e-9)
		fraction := math.Round(math.Max(exact-added, 0)*par*100) / 100
		pos.Shares += added
		pos.EntryPrice /= 1 + ratio
		pos.LastPrice /= 1 + ratio
		pos.PeakClose /= 1 + ratio
		pos.Income += fraction
		note := fmt.Sprintf("配股每股 %.4f 股：增加 %.0f 股，不足一股按面額折現 %.2f 元", ratio, added, fraction)
		if pay := text(ev["CashDividendPaymentDate"]); fraction > 0 && validDate(pay) && pay > e.Date {
			return pos, 0, Receivable{Date: pay, Amount: fraction}, note + "（" + pay + " 入帳）", ""
		}
		return pos, fraction, none, note, ""
	case "split":
		before, after := number(ev["before_price"]), number(ev["after_price"])
		if terms {
			return applySplit(pos, before, after, previous)
		}
		if text(ev["type"]) != "面額變更" || before <= 0 || after <= 0 {
			return pos, 0, none, "", "分割不是面額變更或缺變更前後參考價，不推算換股比例"
		}
		factor := before / after
		n := math.Round(factor)
		if (n != 2 && n != 4 && n != 10) || math.Abs(factor/n-1) > .001 {
			return pos, 0, none, "", fmt.Sprintf("面額變更前後參考價 %.2f／%.2f 的比例 %.4f 不是 2、4 或 10 倍，不推算換股比例", before, after, factor)
		}
		pos.Shares *= n
		pos.EntryPrice /= n
		pos.LastPrice /= n
		pos.PeakClose /= n
		return pos, 0, none, fmt.Sprintf("面額變更：1 股換 %.0f 股，持股 %.0f 股", n, pos.Shares), ""
	case "capital_reduction":
		reason := text(ev["ReasonforCapitalReduction"])
		before, after, opening := number(ev["ClosingPriceonTheLastTradingDay"]), number(ev["PostReductionReferencePrice"]), number(ev["OpeningReferencePrice"])
		if terms && (reason == "Making up losses" || reason == "彌補虧損") {
			return applyLossReduction(pos, before, after, opening, previous, number(ev["ExrightReferencePrice"]), par)
		}
		if reason != "Cash refund" && reason != "現金減資" {
			return pos, 0, none, "", "減資不是現金減資（" + reason + "），不推算減資比例"
		}
		if terms {
			return applyRefund(pos, before, after, opening, previous, e.Cash, par)
		}
		if before <= 0 || after <= parValue || opening <= 0 {
			return pos, 0, none, "", "現金減資缺減資前收盤價或減資後參考價，不推算減資比例"
		}
		r := (after - before) / (after - parValue)
		if r <= 0 || r >= 1 {
			return pos, 0, none, "", fmt.Sprintf("現金減資前後價格 %.2f／%.2f 推得的減資比例 %.4f 不合理", before, after, r)
		}
		if previous <= 0 || math.Abs(previous-before) > .005*before || math.Abs(opening-after) > math.Max(Tick(after, "stock"), .005*after) {
			return pos, 0, none, "", fmt.Sprintf("現金減資的減資前收盤價 %.2f、減資後參考價 %.2f 與行情（前一交易日收盤 %.2f、開盤參考價 %.2f）不符，不推算減資比例", before, after, previous, opening)
		}
		remain := pos.Shares * (1 - r)
		kept := math.Floor(remain + 1e-9)
		if kept <= 0 {
			return pos, 0, none, "", "現金減資後持股不足一股"
		}
		refund := math.Round((pos.Shares*parValue*r+(remain-kept)*parValue)*100) / 100
		held := pos.Shares
		pos.Shares = kept
		pos.EntryPrice = math.Max((pos.EntryPrice-parValue*r)/(1-r), 0)
		pos.LastPrice = math.Max((pos.LastPrice-parValue*r)/(1-r), 0)
		if pos.PeakClose > 0 {
			pos.PeakClose = math.Max((pos.PeakClose-parValue*r)/(1-r), 0)
		}
		pos.Income += refund
		return pos, refund, none, fmt.Sprintf("現金減資 %.2f%%：持股 %.0f 股減為 %.0f 股，退還現金 %.2f 元", r*100, held, kept, refund), ""
	}
	return pos, 0, none, "", e.Block
}

// applySplit turns a held stock's or fund's shares into those after a split, a
// reverse split or a change of par value, at the one ratio the exchange's
// prices before and after it tell. What does not make a whole share is paid
// at the price after.
func applySplit(pos Position, before, after, previous float64) (Position, float64, Receivable, string, string) {
	none := Receivable{}
	n, d := shareaction.SplitRatio(before, after)
	if n == 0 {
		return pos, 0, none, "", fmt.Sprintf("分割前後參考價 %.2f／%.2f 推不出唯一的換股比例", before, after)
	}
	if previous <= 0 || math.Abs(previous-before) > .005*before {
		return pos, 0, none, "", fmt.Sprintf("分割前參考價 %.2f 與前一交易日收盤 %.2f 不符，不推算換股比例", before, previous)
	}
	factor := float64(n) / float64(d)
	exact := pos.Shares * factor
	kept := math.Floor(exact + 1e-6)
	if kept <= 0 {
		return pos, 0, none, "", "分割後持股不足一股"
	}
	fraction := math.Round(math.Max(exact-kept, 0)*after*100) / 100
	pos.Shares = kept
	pos.EntryPrice /= factor
	pos.LastPrice /= factor
	pos.PeakClose /= factor
	pos.Income += fraction
	note := fmt.Sprintf("分割或面額變更：%d 股換 %d 股，持股 %.0f 股", d, n, kept)
	if fraction > 0 {
		note += fmt.Sprintf("，不足一股折現 %.2f 元", fraction)
	}
	return pos, fraction, none, note, ""
}

// applyLossReduction takes the shares a capital reduction cancels to cover
// losses off a held stock: nothing is paid, so the price rises by the same
// ratio. What does not make a whole share is paid at par.
func applyLossReduction(pos Position, before, after, opening, previous, exright, par float64) (Position, float64, Receivable, string, string) {
	none := Receivable{}
	if before <= 0 || after <= before || opening <= 0 || exright > 0 {
		return pos, 0, none, "", "彌補虧損減資缺減資前收盤價或減資後參考價，或同時辦理增資，不推算減資比例"
	}
	if previous <= 0 || math.Abs(previous-before) > .005*before || math.Abs(opening-after) > math.Max(Tick(after, "stock"), .005*after) {
		return pos, 0, none, "", fmt.Sprintf("彌補虧損減資的減資前收盤價 %.2f、減資後參考價 %.2f 與行情（前一交易日收盤 %.2f、開盤參考價 %.2f）不符，不推算減資比例", before, after, previous, opening)
	}
	factor := before / after
	exact := pos.Shares * factor
	kept := math.Floor(exact + 1e-9)
	if kept <= 0 {
		return pos, 0, none, "", "彌補虧損減資後持股不足一股"
	}
	held, fraction := pos.Shares, math.Round((exact-kept)*par*100)/100
	pos.Shares = kept
	pos.EntryPrice /= factor
	pos.LastPrice /= factor
	pos.PeakClose /= factor
	pos.Income += fraction
	return pos, fraction, none, fmt.Sprintf("彌補虧損減資 %.2f%%：持股 %.0f 股減為 %.0f 股，不足一股按面額折現 %.2f 元", (1-factor)*100, held, kept, fraction), ""
}

// applyRefund cancels the shares a cash capital reduction pays back at par.
// The price after is the one before, without the cash dividends of the
// suspension and the refund, over the shares left, so the two prices tell the
// ratio, unless they are too near the par.
func applyRefund(pos Position, before, after, opening, previous, dividend, par float64) (Position, float64, Receivable, string, string) {
	none := Receivable{}
	if before <= 0 || after <= 0 || opening <= 0 {
		return pos, 0, none, "", "現金減資缺減資前收盤價或減資後參考價，不推算減資比例"
	}
	if math.Abs(after-par) < .1 {
		return pos, 0, none, "", fmt.Sprintf("現金減資後參考價 %.2f 太接近面額 %g 元，推不出減資比例", after, par)
	}
	r := (after - before + dividend) / (after - par)
	if r <= 0 || r >= 1 {
		return pos, 0, none, "", fmt.Sprintf("現金減資前後價格 %.2f／%.2f 推得的減資比例 %.4f 不合理", before, after, r)
	}
	if previous <= 0 || math.Abs(previous-before) > .005*before || math.Abs(opening-after) > math.Max(Tick(after, "stock"), .005*after) {
		return pos, 0, none, "", fmt.Sprintf("現金減資的減資前收盤價 %.2f、減資後參考價 %.2f 與行情（前一交易日收盤 %.2f、開盤參考價 %.2f）不符，不推算減資比例", before, after, previous, opening)
	}
	remain := pos.Shares * (1 - r)
	kept := math.Floor(remain + 1e-9)
	if kept <= 0 {
		return pos, 0, none, "", "現金減資後持股不足一股"
	}
	held, refund := pos.Shares, math.Round((pos.Shares*par*r+(remain-kept)*par)*100)/100
	pos.Shares = kept
	pos.EntryPrice = math.Max((pos.EntryPrice-par*r)/(1-r), 0)
	pos.LastPrice = math.Max((pos.LastPrice-dividend-par*r)/(1-r), 0)
	if pos.PeakClose > 0 {
		pos.PeakClose = math.Max((pos.PeakClose-par*r)/(1-r), 0)
	}
	pos.Income += refund
	return pos, refund, none, fmt.Sprintf("現金減資 %.2f%%：持股 %.0f 股減為 %.0f 股，退還現金 %.2f 元", r*100, held, kept, refund), ""
}
