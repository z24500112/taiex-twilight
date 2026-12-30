package research

import (
	"fmt"
	"math"
	"strings"
	"time"
)

// EngineVersion is the current research engine. From research-v23 a held
// stock's stock dividend counts on the par value of its day, not always 10,
// also when new shares are offered for cash the same day; a split takes any
// ratio the exchange's prices tell, a fund's too; a capital reduction that
// covers losses is applied (applyAction). Each used to stop a backtest (user,
// 2026-12-30).
const EngineVersion = "research-v23-corporate-terms"

// From research-v22 a screening
// passes over a day on which a stock traded only odd lots or a block, which
// has no price: its averages, KD, MACD and bands go on from the day before, as
// on TradingView, where that day has no candle (user, 2026-12-27). A backtest
// keeps treating it as a suspended day (research-v10).
const OddLotDaysEngineVersion = "research-v22-odd-lot-days"

// From research-v21 a strategy
// with a take-profit, stop-loss, hold or add condition reads the bars before
// the purchase on that day and after it. From research-v14 on they were not
// there on the day itself, which stopped a backtest whose condition reads
// back, and came back empty the day after: without a volume of the day before
// an order was turned down, a sale put off a day and an add dropped.
const RecentBarsEngineVersion = "research-v21-recent-bars"

// From research-v20 monthly
// revenue and the statements' figures count from the day by which they must
// be filed, or from the day the site had them when that came first
// (applyFilings; user, 2026-12-23). Before, only those with evidence of their
// announcement counted, and there was none.
const FilingDeadlinesEngineVersion = "research-v20-filing-deadlines"

// From research-v19 a
// short or swing strategy's conditions may read the 盤中價 fields at a time
// of the day (intraday-fields-v1): such a condition is judged at that time,
// every other field from the trading day before, and its order fills at the
// next minute with a trade, the official minute K's open.
const IntradayConditionsEngineVersion = "research-v19-intraday-conditions"

// From research-v18 a
// condition may read the market: the TAIEX's and the TPEx index's official
// daily close and their moving averages (marketFields), the same for every
// stock on a day.
const MarketIndexEngineVersion = "research-v18-market-index"

// From research-v17 a
// stock's delisting day and the days after it are not missing data: the
// stock no longer trades, and a held one stays at its last close
// (Portfolio.DelistingDays).
const DelistingEngineVersion = "research-v17-delistings"

// From research-v16 a
// condition set may keep a stock past its hold days while its hold
// condition holds, and buy more of it when its add condition holds
// (Portfolio.HoldAndAdd).
const HoldAddEngineVersion = "research-v16-hold-and-add"

// From research-v15 a
// strategy's pool may follow a 快速選股 template: each day the template
// selects stocks as the screening page does, and only those are tried for
// entry; held stocks leave by their sets as before.
const ScreenedPoolEngineVersion = "research-v15-screened-pool"

// From research-v14 a
// condition set may have a take-profit and a stop-loss condition, which may
// read the held position: its return, days held and fall from its highest
// close (ResolvedSet.riskConditions, Portfolio.ExitConditions).
const ExitConditionEngineVersion = "research-v14-exit-conditions"

// From research-v13 a strategy may have up to five entry and exit pairs
// (ConditionSet): a stock enters by the first whose entry holds and leaves by
// that set's exit, hold days, stop loss and take profit; purchases go to
// earlier sets first.
const ConditionSetEngineVersion = "research-v13-condition-sets"

// From research-v12 a daily backtest does not enter a stock listed within
// its range while the bars since its listing are fewer than its conditions
// read back, and goes on.
const ListingEngineVersion = "research-v12-new-listings"

// From research-v11 a held
// stock's stock dividend, par-value change and cash capital reduction adjust
// its shares and cash, from their evidence checked against the exchange's
// prices (portfolio.go corporateAction), instead of stopping the backtest.
const CorporateEngineVersion = "research-v11-corporate-actions"

// From research-v10 a daily backtest treats a day without regular-session
// trades (odd lots only, so no close) as it treats a suspended day.
const UntradedEngineVersion = "research-v10-untraded-days"

// From research-v9 a daily backtest goes on past a stock whose conditions
// cannot be computed because a trading suspension lies in their window
// (portfolio.go suspensionWindow).
const SuspensionEngineVersion = "research-v9-suspension-windows"
const P2HornEngineVersion = "research-v8-p2-horns"
const LegacyHornEngineVersion = "research-v7-bollinger-horns"
const WholeChipEngineVersion = "research-v6-whole-lot-chips"
const VolumeEngineVersion = "research-v5-chart-volume"
const IntervalEngineVersion = "research-v4-broker-interval"
const HolderEngineVersion = "research-v3-weekly-holders"
const ChipEngineVersion = "research-v2-chip-capital"

type Operand struct {
	Field     string `json:"field,omitempty"`
	Value     any    `json:"value,omitempty"`
	Lag       int    `json:"lag,omitempty"`
	Window    int    `json:"window,omitempty"`
	Aggregate string `json:"aggregate,omitempty"`
	Period    int    `json:"period,omitempty"`
	// At is a 盤中價 field's time: IntradayLatest or HH:MM (intraday-fields-v1).
	At string `json:"at,omitempty"`
}
type Condition struct {
	Op       string      `json:"op"`
	Shortcut string      `json:"shortcut,omitempty"` // Editor provenance, independent of evaluation.
	Children []Condition `json:"children,omitempty"`
	Left     Operand     `json:"left,omitempty"`
	Right    Operand     `json:"right,omitempty"`
	Upper    *float64    `json:"upper,omitempty"`
	Window   int         `json:"window,omitempty"`
	Count    int         `json:"count,omitempty"`
	// Text is what an op of PineText looks for (快速選股 only).
	Text *TextRule `json:"text,omitempty"`
}
type Definition struct {
	// WatchOnly limits a draft's stock pool to the owner's watchlist, or to
	// the groups named. Publishing a version writes the stocks watched then
	// into Symbols with the day in WatchedOn, so a version's pool is fixed
	// like the rest of it.
	WatchOnly     bool      `json:"watch_only,omitempty"`
	WatchGroupIDs []int64   `json:"watch_group_ids,omitempty"`
	WatchedOn     string    `json:"watched_on,omitempty"`
	HornLookback  int       `json:"horn_lookback,omitempty"`
	Type          string    `json:"type"`
	Interval      int       `json:"interval"`
	Symbols       []string  `json:"symbols"`
	Markets       []string  `json:"markets"`
	IncludeETF    bool      `json:"include_etf"`
	Entry         Condition `json:"entry"`
	Exit          Condition `json:"exit"`
	Sort          Operand   `json:"sort"`
	Descending    bool      `json:"descending"`
	InitialCash   float64   `json:"initial_cash"`
	MaxPositions  int       `json:"max_positions"`
	Allocation    float64   `json:"allocation"`
	HoldDays      int       `json:"hold_days"`
	StopLoss      float64   `json:"stop_loss"`
	TakeProfit    float64   `json:"take_profit"`
	Commission    float64   `json:"commission"`
	MinimumFee    float64   `json:"minimum_fee"`
	Slippage      float64   `json:"slippage"`
	Participation float64   `json:"participation"`
	LastEntry     string    `json:"last_entry"`
	Flatten       string    `json:"flatten"`
	PoolSize      int       `json:"pool_size"`
	// Sets are the strategy's entry and exit pairs when it has named or more
	// than one (research-v13). Entry and Exit then hold the first's.
	Sets []ConditionSet `json:"sets,omitempty"`
	// Screen links the pool to a 快速選股 template (research-v15): each day
	// only the stocks it selects are tried for entry.
	Screen *PoolScreen `json:"screen,omitempty"`
	// Combo is the combination of rules a published version was made from
	// (規則組合); it changes nothing of how it trades.
	Combo *ComboSource `json:"combo,omitempty"`
}

// PoolScreen is the template a strategy's pool follows. A draft names it;
// a published version holds its definition as it was then, a watchlist
// scope fixed into symbols.
type PoolScreen struct {
	ScreenerID int64             `json:"screener_id"`
	Name       string            `json:"name"`
	Definition *ScreenDefinition `json:"definition,omitempty"`
}

// MaxConditionSets is how many entry and exit pairs a strategy may have.
const MaxConditionSets = 5

// ConditionSet is one of a strategy's entry and exit pairs. A stock entered
// by a set leaves by its exit, hold days, stop loss and take profit; a blank
// one takes the strategy's.
type ConditionSet struct {
	Name       string    `json:"name,omitempty"`
	Entry      Condition `json:"entry"`
	Exit       Condition `json:"exit"`
	HoldDays   *int      `json:"hold_days,omitempty"`
	StopLoss   *float64  `json:"stop_loss,omitempty"`
	TakeProfit *float64  `json:"take_profit,omitempty"`
	// TakeProfitIf and StopLossIf are conditions a held stock leaves by,
	// which may read its position (research-v14).
	TakeProfitIf *Condition `json:"take_profit_if,omitempty"`
	StopLossIf   *Condition `json:"stop_loss_if,omitempty"`
	// HoldIf keeps a held stock past its hold days while it holds; AddIf buys
	// more of it, AddRatio of a stock's allocation each time, up to MaxAdds
	// times (research-v16).
	HoldIf   *Condition `json:"hold_if,omitempty"`
	AddIf    *Condition `json:"add_if,omitempty"`
	AddRatio *float64   `json:"add_ratio,omitempty"`
	MaxAdds  *int       `json:"max_adds,omitempty"`
}

// The defaults of a set's adds: half a stock's allocation, twice at most.
const (
	defaultAddRatio = .5
	defaultMaxAdds  = 2
)

// ResolvedSet is a condition set with the strategy's settings in its blanks.
type ResolvedSet struct {
	Name         string
	Entry        Condition
	Exit         Condition
	HoldDays     int
	StopLoss     float64
	TakeProfit   float64
	TakeProfitIf *Condition
	StopLossIf   *Condition
	HoldIf       *Condition
	AddIf        *Condition
	AddRatio     float64
	MaxAdds      int
}

// riskConditions are the set's take-profit and stop-loss conditions with
// the reason a sale by each is given.
func (s ResolvedSet) riskConditions() []riskCondition {
	out := []riskCondition{}
	if s.TakeProfitIf != nil {
		out = append(out, riskCondition{*s.TakeProfitIf, "停利條件"})
	}
	if s.StopLossIf != nil {
		out = append(out, riskCondition{*s.StopLossIf, "停損條件"})
	}
	return out
}

type riskCondition struct {
	Condition Condition
	Reason    string
}

// positionConditions are all of the set's conditions that read the held
// position: take profit, stop loss, hold and add.
func (s ResolvedSet) positionConditions() []riskCondition {
	out := s.riskConditions()
	if s.HoldIf != nil {
		out = append(out, riskCondition{*s.HoldIf, "續抱條件"})
	}
	if s.AddIf != nil {
		out = append(out, riskCondition{*s.AddIf, "加碼條件"})
	}
	return out
}

// Normalize keeps Entry and Exit the first set's, for the readers of one
// pair: screening, the stock page's check and the released engines.
func (d *Definition) Normalize() {
	if len(d.Sets) > 0 {
		d.Entry, d.Exit = d.Sets[0].Entry, d.Sets[0].Exit
	}
}

// ConditionSets are the strategy's sets in order, resolved; a strategy
// without Sets has its Entry and Exit as its one.
func (d Definition) ConditionSets() []ResolvedSet {
	sets := d.Sets
	if len(sets) == 0 {
		sets = []ConditionSet{{Entry: d.Entry, Exit: d.Exit}}
	}
	out := make([]ResolvedSet, len(sets))
	for i, s := range sets {
		r := ResolvedSet{Name: strings.TrimSpace(s.Name), Entry: s.Entry, Exit: s.Exit, HoldDays: d.HoldDays, StopLoss: d.StopLoss, TakeProfit: d.TakeProfit, TakeProfitIf: s.TakeProfitIf, StopLossIf: s.StopLossIf,
			HoldIf: s.HoldIf, AddIf: s.AddIf, AddRatio: defaultAddRatio, MaxAdds: defaultMaxAdds}
		if s.AddRatio != nil {
			r.AddRatio = *s.AddRatio
		}
		if s.MaxAdds != nil {
			r.MaxAdds = *s.MaxAdds
		}
		if r.Name == "" {
			r.Name = fmt.Sprintf("第 %d 套", i+1)
		}
		if s.HoldDays != nil {
			r.HoldDays = *s.HoldDays
		}
		if s.StopLoss != nil {
			r.StopLoss = *s.StopLoss
		}
		if s.TakeProfit != nil {
			r.TakeProfit = *s.TakeProfit
		}
		out[i] = r
	}
	return out
}

func DefaultDefinition() Definition {
	return Definition{Type: "short", Interval: 5, Markets: []string{"twse", "tpex"}, Entry: Condition{Op: "gt", Left: Operand{Field: "close"}, Right: Operand{Field: "sma", Period: 20}}, Exit: Condition{Op: "lt", Left: Operand{Field: "close"}, Right: Operand{Field: "sma", Period: 20}}, Sort: Operand{Field: "amount"}, Descending: true, InitialCash: 1000000, MaxPositions: 10, Allocation: .1, HoldDays: 5, Commission: .001425, MinimumFee: 20, Slippage: .0005, Participation: .01, LastEntry: "13:00", Flatten: "13:20", PoolSize: 20}
}
func (d Definition) Validate() error {
	if err := validateHornLookback(d.HornLookback); err != nil {
		return err
	}
	if d.Type != "intraday" && d.Type != "short" && d.Type != "swing" {
		return fmt.Errorf("交易類型必須為當沖、短線或波段")
	}
	if d.Interval != 1 && d.Interval != 5 && d.Interval != 10 && d.Interval != 15 && d.Interval != 30 && d.Interval != 60 {
		return fmt.Errorf("分鐘週期不正確")
	}
	if len(d.Symbols) > 3000 || len(d.Markets) == 0 {
		return fmt.Errorf("請選擇股票市場")
	}
	if d.WatchGroupIDs != nil {
		if !d.WatchOnly {
			return fmt.Errorf("指定群組須先選擇僅自選股")
		}
		if len(d.WatchGroupIDs) == 0 || len(d.WatchGroupIDs) > 50 {
			return fmt.Errorf("請至少選擇一個群組，最多50組")
		}
	}
	for _, m := range d.Markets {
		if m != "twse" && m != "tpex" {
			return fmt.Errorf("回測僅支援上市、上櫃")
		}
	}
	for _, s := range d.Symbols {
		if len(s) > 12 || strings.TrimSpace(s) == "" {
			return fmt.Errorf("股票代號不正確")
		}
	}
	if d.InitialCash < 1000 || d.InitialCash > 1e12 || d.MaxPositions < 1 || d.MaxPositions > 100 || d.HoldDays < 1 || d.HoldDays > 1250 || d.PoolSize < 1 || d.PoolSize > 3000 {
		return fmt.Errorf("資金、持倉、持有天數或股票池設定超出範圍")
	}
	for _, n := range []float64{d.InitialCash, d.Allocation, d.StopLoss, d.TakeProfit, d.Commission, d.MinimumFee, d.Slippage, d.Participation} {
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
			return fmt.Errorf("參數需為有效非負數")
		}
	}
	if d.Allocation <= 0 || d.Allocation > 1 || d.Participation <= 0 || d.Participation > 1 || d.Commission > .05 || d.Slippage > .1 || d.StopLoss > 1 || d.TakeProfit > 10 || d.MinimumFee > 10000 {
		return fmt.Errorf("比例或費用超出範圍")
	}
	for _, s := range []string{d.LastEntry, d.Flatten} {
		if _, e := time.Parse("15:04", s); e != nil {
			return fmt.Errorf("時間格式需為 HH:mm")
		}
	}
	if d.LastEntry < "09:00" || d.Flatten > "13:24" || d.LastEntry >= d.Flatten {
		return fmt.Errorf("停止進場時間須早於平倉時間，且介於09:00至13:24")
	}
	if len(d.Sets) > MaxConditionSets {
		return fmt.Errorf("進出場條件最多 %d 套", MaxConditionSets)
	}
	for i, s := range d.Sets {
		label := fmt.Sprintf("第 %d 套", i+1)
		if len([]rune(strings.TrimSpace(s.Name))) > 40 {
			return fmt.Errorf("%s的名稱最多 40 字", label)
		}
		if s.HoldDays != nil && (*s.HoldDays < 1 || *s.HoldDays > 1250) {
			return fmt.Errorf("%s的持有天數需為 1～1250", label)
		}
		for _, n := range []*float64{s.StopLoss, s.TakeProfit} {
			if n != nil && (math.IsNaN(*n) || math.IsInf(*n, 0) || *n < 0) {
				return fmt.Errorf("%s的停損、停利需為有效非負數", label)
			}
		}
		if s.StopLoss != nil && *s.StopLoss > 1 || s.TakeProfit != nil && *s.TakeProfit > 10 {
			return fmt.Errorf("%s的停損或停利超出範圍", label)
		}
		if s.AddRatio != nil && (math.IsNaN(*s.AddRatio) || *s.AddRatio <= 0 || *s.AddRatio > 5) {
			return fmt.Errorf("%s的加碼比例需大於 0、最多 500%%", label)
		}
		if s.MaxAdds != nil && (*s.MaxAdds < 1 || *s.MaxAdds > 10) {
			return fmt.Errorf("%s的最多加碼次數需為 1～10", label)
		}
	}
	for _, set := range d.ConditionSets() {
		count := 0
		label := ""
		if len(d.Sets) > 1 {
			label = set.Name + "："
		}
		for _, c := range []Condition{set.Entry, set.Exit} {
			if e := validateCondition(c, 0, &count); e != nil {
				return fmt.Errorf("%s%w", label, e)
			}
			if e := noPositionFields(c); e != nil {
				return fmt.Errorf("%s%w", label, e)
			}
		}
		for _, rc := range set.positionConditions() {
			if d.Type == "intraday" {
				return fmt.Errorf("停利、停損、續抱、加碼條件只支援短線與波段策略")
			}
			n := 0
			if e := validateCondition(rc.Condition, 0, &n); e != nil {
				return fmt.Errorf("%s%s：%w", label, rc.Reason, e)
			}
			if e := positionFieldsNow(rc.Condition, false); e != nil {
				return fmt.Errorf("%s%s：%w", label, rc.Reason, e)
			}
		}
	}
	if d.Sort.Field != "" {
		if f, _ := FieldByID(d.Sort.Field); f.Position {
			return fmt.Errorf("%s只能用在停利、停損條件", f.Name)
		}
	}
	if d.Screen != nil {
		if d.Type == "intraday" {
			return fmt.Errorf("連動快速選股只支援短線與波段策略")
		}
		if d.Screen.ScreenerID <= 0 {
			return fmt.Errorf("請選擇快速選股範本")
		}
		if d.WatchOnly {
			return fmt.Errorf("連動快速選股時，股票範圍由範本決定")
		}
		if s := d.Screen.Definition; s != nil {
			if s.Pine != nil {
				return fmt.Errorf("Pine 腳本選股範本不能連動策略")
			}
			if s.WatchOnly {
				return fmt.Errorf("範本的自選股範圍須在發布時固定")
			}
			if e := s.Validate(); e != nil {
				return fmt.Errorf("選股範本：%w", e)
			}
			if s.HasIntraday() {
				return fmt.Errorf("含盤中價欄位的快速選股範本不能連動為策略的選股池")
			}
			if len(s.TextScripts()) > 0 {
				return fmt.Errorf("含腳本文字條件的快速選股範本不能連動為策略的選股池")
			}
		}
	}
	if e := validateOperand(d.Sort); e != nil {
		return e
	}
	if operandType(d.Sort) != "number" {
		return fmt.Errorf("排序欄位必須為數值")
	}
	if e := d.validateIntraday(); e != nil {
		return e
	}
	for key := range NeededFields(d) {
		f, _ := FieldByID(key)
		if f.ScreenOnly {
			if _, ok := valuationFieldByID(key); ok {
				return fmt.Errorf("%s僅供快速選股：這是模型估算，不能用於交易策略", f.Name)
			}
			if _, ok := industryFieldByID(key); ok {
				return fmt.Errorf("%s僅供快速選股：過去的日子也用目前的產業分類，不能用於交易策略", f.Name)
			}
			return fmt.Errorf("%s僅供快速選股：歷史發布時間未驗證，不能用於交易策略", f.Name)
		}
	}
	if d.IncludeETF {
		for key := range NeededFields(d) {
			f, _ := FieldByID(key)
			if f.StockOnly {
				return fmt.Errorf("%s不適用 ETF；請移除該條件或取消 ETF 股票池", f.Name)
			}
		}
	}
	return nil
}
func operandType(o Operand) string {
	if o.Field != "" {
		f, _ := FieldByID(o.Field)
		if f.Unit == "布林值" {
			return "boolean"
		}
		if f.Unit == "分類" {
			return "string"
		}
		return "number"
	}
	switch o.Value.(type) {
	case bool:
		return "boolean"
	case string:
		return "string"
	default:
		return "number"
	}
}
func validateOperand(o Operand) error {
	if o.Lag < 0 || o.Lag > 1250 || o.Window < 0 || o.Window > 1250 || o.Period < 0 || o.Period > 500 {
		return fmt.Errorf("觀察期間超出範圍")
	}
	if o.Field != "" {
		if _, ok := FieldByID(o.Field); !ok {
			return fmt.Errorf("未知欄位 %s", o.Field)
		}
		if chartVolumePeriod(o.Field) > 0 && o.Period != 0 {
			return fmt.Errorf("成交量均5、均20與五期均量百分比採固定期數；可另設前期或期間運算")
		}
	} else {
		switch v := o.Value.(type) {
		case float64:
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return fmt.Errorf("無效數值")
			}
		case string:
			if len(v) > 100 {
				return fmt.Errorf("文字過長")
			}
		case bool:
		default:
			return fmt.Errorf("請選擇欄位或常數")
		}
	}
	switch o.Aggregate {
	case "", "sum", "mean", "min", "max":
	default:
		return fmt.Errorf("未知區間運算")
	}
	if o.Aggregate != "" && (operandType(o) != "number" || o.Window < 1) {
		return fmt.Errorf("期間運算需使用數值欄位並指定有效期間")
	}
	return nil
}
func validateCondition(c Condition, depth int, count *int) error {
	return validateConditionOf(c, depth, count, false)
}

// validateConditionOf is validateCondition; texts allows what a script writes
// on the day's candle as a condition, which only a 快速選股 can judge.
func validateConditionOf(c Condition, depth int, count *int, texts bool) error {
	*count++
	if depth > 8 || *count > 100 {
		return fmt.Errorf("條件最多8層、100節點")
	}
	switch c.Op {
	case "and", "or", "not", "consecutive", "count":
		if len(c.Children) == 0 || len(c.Children) > 20 {
			return fmt.Errorf("條件群組不可空白，最多20項")
		}
		if c.Op != "and" && c.Op != "or" && len(c.Children) != 1 {
			return fmt.Errorf("此運算只能有一個子條件")
		}
		if (c.Op == "count" || c.Op == "consecutive") && (c.Window < 1 || c.Window > 1250 || c.Count < 0 || c.Count > c.Window) {
			return fmt.Errorf("連續／次數期間不正確")
		}
		for _, ch := range c.Children {
			// Earlier bars' texts are not calculated: only the day's.
			if e := validateConditionOf(ch, depth+1, count, texts && c.Op != "count" && c.Op != "consecutive"); e != nil {
				return e
			}
		}
	case PineText:
		if !texts {
			return fmt.Errorf("腳本文字條件只能用在快速選股，且不能放進連續成立或期間次數")
		}
		return c.Text.Validate()
	case "gt", "gte", "lt", "lte", "eq", "neq", "cross_up", "cross_down", "between":
		if e := validateOperand(c.Left); e != nil {
			return e
		}
		if e := validateOperand(c.Right); e != nil {
			return e
		}
		if operandType(c.Left) != operandType(c.Right) {
			return fmt.Errorf("比較兩端的資料型別不相容")
		}
		if c.Op != "eq" && c.Op != "neq" && operandType(c.Left) != "number" {
			return fmt.Errorf("大小比較、交叉與區間條件必須使用數值")
		}
		if c.Left.Field != "" && c.Right.Field != "" {
			left, _ := FieldByID(c.Left.Field)
			right, _ := FieldByID(c.Right.Field)
			if left.Unit != right.Unit {
				return fmt.Errorf("比較欄位的單位不同：%s／%s", left.Unit, right.Unit)
			}
		}
		if c.Op == "between" && (c.Upper == nil || math.IsNaN(*c.Upper) || math.IsInf(*c.Upper, 0)) {
			return fmt.Errorf("請填區間上限")
		}
	default:
		return fmt.Errorf("未知條件運算 %s", c.Op)
	}
	return nil
}

type Bar struct {
	MissingPriceRow bool                     `json:"missing_price_row,omitempty"`
	VolumeMissing   bool                     `json:"volume_missing,omitempty"`
	VolumeGap       bool                     `json:"volume_gap,omitempty"`
	Session         string                   `json:"session,omitempty"`
	Forming         bool                     `json:"forming,omitempty"`
	FieldInfo       map[string]ChipFieldInfo `json:"field_info,omitempty"`
	Entry           *Explanation             `json:"entry,omitempty"`
	Exit            *Explanation             `json:"exit,omitempty"`
	Rank            *float64                 `json:"rank,omitempty"`
	// Sets are the second and later condition sets' entry and exit, as the
	// snapshot computed them (research-v13).
	Sets []SetResult `json:"sets,omitempty"`
	// Pool: the strategy's 快速選股 template selected the stock this day
	// (research-v15).
	Pool bool `json:"pool,omitempty"`
	// Texts are what each script of a 快速選股's 腳本文字 conditions wrote on
	// this bar, by the script's hash.
	Texts map[string]*ScriptText `json:"-"`
	// Timed are the sets' 盤中價 entries and exits judged at their times,
	// and Fills where an order decided at a time fills (research-v19).
	Timed         []TimedResult           `json:"timed,omitempty"`
	Fills         map[string]IntradayFill `json:"fills,omitempty"`
	Key           string                  `json:"key"`
	Date          string                  `json:"date"`
	Symbol        string                  `json:"symbol"`
	Market        string                  `json:"market"`
	Kind          string                  `json:"kind"`
	Open          float64                 `json:"open"`
	High          float64                 `json:"high"`
	Low           float64                 `json:"low"`
	Close         float64                 `json:"close"`
	Volume        float64                 `json:"volume"`
	Amount        float64                 `json:"amount"`
	Values        map[string]any          `json:"values"`
	Revision      int64                   `json:"revision"`
	Gap           bool                    `json:"gap"`
	ConfirmedZero bool                    `json:"confirmed_zero"`
	// Untraded: a screening's day of odd lots or a block trade only. It has
	// no price and is no gap (research-v22).
	Untraded bool `json:"untraded,omitempty"`
}
type Explanation struct {
	LeftInfo  *ChipFieldInfo `json:"left_info,omitempty"`
	RightInfo *ChipFieldInfo `json:"right_info,omitempty"`
	Op        string         `json:"op"`
	Result    *bool          `json:"result"`
	Left      any            `json:"left,omitempty"`
	Right     any            `json:"right,omitempty"`
	Reason    string         `json:"reason,omitempty"`
	// NoBase: without a result for want of nothing but a growth of revenue
	// that cannot be worked out (growthAbsent). The condition does not hold.
	NoBase bool `json:"no_base,omitempty"`
	// Lines are what a script wrote on the candle, Found the phrases in them
	// (PineText).
	Lines    []string      `json:"lines,omitempty"`
	Found    []string      `json:"found,omitempty"`
	Children []Explanation `json:"children,omitempty"`
}

func truth(v bool) *bool { return &v }
func num(v any) (float64, bool) {
	n, ok := v.(float64)
	return n, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}

// SetResult is a condition set's entry and exit on a bar.
type SetResult struct {
	Entry *Explanation `json:"entry,omitempty"`
	Exit  *Explanation `json:"exit,omitempty"`
}

// setEntry and setExit are set k's precomputed entry and exit on the bar.
func (b Bar) setEntry(k int) *Explanation {
	if k == 0 {
		return b.Entry
	}
	if k-1 < len(b.Sets) {
		return b.Sets[k-1].Entry
	}
	return nil
}
func (b Bar) setExit(k int) *Explanation {
	if k == 0 {
		return b.Exit
	}
	if k-1 < len(b.Sets) {
		return b.Sets[k-1].Exit
	}
	return nil
}

// noPositionFields: a held position's fields are for the take-profit and
// stop-loss conditions alone; elsewhere there is no position to read.
func noPositionFields(c Condition) error {
	for _, o := range []Operand{c.Left, c.Right} {
		if o.Field == "" {
			continue
		}
		if f, _ := FieldByID(o.Field); f.Position {
			return fmt.Errorf("%s只能用在停利、停損條件", f.Name)
		}
	}
	for _, child := range c.Children {
		if e := noPositionFields(child); e != nil {
			return e
		}
	}
	return nil
}

// positionFieldsNow: a position is known on the day it is judged, not
// before: its fields take no lag, window or aggregate, and sit in no count,
// consecutive or cross condition. within is whether c is inside one.
func positionFieldsNow(c Condition, within bool) error {
	within = within || c.Op == "count" || c.Op == "consecutive" || c.Op == "cross_up" || c.Op == "cross_down"
	for _, o := range []Operand{c.Left, c.Right} {
		if o.Field == "" {
			continue
		}
		f, _ := FieldByID(o.Field)
		if !f.Position {
			continue
		}
		if within || o.Lag != 0 || o.Window > 1 || o.Aggregate != "" {
			return fmt.Errorf("%s只能比較當天的值，不能往前取值、做期間統計或交叉判斷", f.Name)
		}
	}
	for _, child := range c.Children {
		if e := positionFieldsNow(child, within); e != nil {
			return e
		}
	}
	return nil
}
