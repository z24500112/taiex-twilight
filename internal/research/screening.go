package research

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

type ScreenDefinition struct {
	HornLookback  int       `json:"horn_lookback,omitempty"`
	CapitalTiers  []string  `json:"capital_tiers,omitempty"`
	SortCapital   bool      `json:"sort_capital,omitempty"`
	Markets       []string  `json:"markets"`
	Symbols       []string  `json:"symbols"`
	IncludeETF    bool      `json:"include_etf"`
	WatchOnly     bool      `json:"watch_only"`
	WatchGroupIDs []int64   `json:"watch_group_ids,omitempty"`
	Condition     Condition `json:"condition"`
	Sort          Operand   `json:"sort"`
	Descending    bool      `json:"descending"`
	// A Pine Screener run computes a member's v6 indicator on each stock of
	// the scope instead of the rule condition (internal/pinescreen).
	Pine *PineScreen `json:"pine,omitempty"`
}

// PineScreen is the indicator a Pine Screener run computes, as saved when the
// run started: later edits to the member's script do not change the run.
type PineScreen struct {
	ScriptID  int64          `json:"script_id"`
	Name      string         `json:"name"`
	Source    string         `json:"source"`
	Timeframe string         `json:"timeframe"`
	Inputs    map[string]any `json:"inputs,omitempty"`
	// TradingView's Pine Screener calculates the last 500 bars of each symbol.
	Bars int `json:"bars"`
}

// PineScreenTimeframes are the Pine Screener's timeframes on TradingView.
var PineScreenTimeframes = []string{"1", "5", "15", "30", "60", "120", "240", "1D", "1W", "1M"}

func (p PineScreen) Validate() error {
	if p.ScriptID <= 0 {
		return fmt.Errorf("請從我的腳本庫選擇指標")
	}
	if !slices.Contains(PineScreenTimeframes, p.Timeframe) {
		return fmt.Errorf("Pine 選股器的週期須為 1、5、15、30 分，1、2、4 小時，日、週或月")
	}
	if p.Bars != 500 {
		return fmt.Errorf("Pine 選股器計算每檔最近 500 根 K 棒")
	}
	if len(p.Inputs) > 200 {
		return fmt.Errorf("腳本參數過多")
	}
	return nil
}

func DefaultScreen() ScreenDefinition {
	d := DefaultDefinition()
	return ScreenDefinition{HornLookback: 60, Markets: d.Markets, Condition: Condition{Op: "and", Children: []Condition{d.Entry}}, Sort: d.Sort, Descending: true}
}
func (d ScreenDefinition) Research() Definition {
	v := DefaultDefinition()
	v.HornLookback = d.HornLookback
	if v.HornLookback == 0 {
		v.HornLookback = 60
	}
	v.Markets = d.Markets
	v.Symbols = d.Symbols
	v.IncludeETF = d.IncludeETF
	v.Entry = d.Condition
	v.Exit = Condition{Op: "eq", Left: Operand{Value: 0.}, Right: Operand{Value: 1.}}
	v.Sort = d.Sort
	if d.SortCapital {
		v.Sort = Operand{Value: 0.}
	}
	return v
}
func ValidCapitalTiers(tiers []string) bool {
	seen := map[string]bool{}
	for _, tier := range tiers {
		switch tier {
		case "small", "mid_small", "medium", "large":
		default:
			return false
		}
		if seen[tier] {
			return false
		}
		seen[tier] = true
	}
	return true
}
func (d ScreenDefinition) Validate() error {
	if err := validateHornLookback(d.HornLookback); err != nil {
		return err
	}
	if d.WatchGroupIDs != nil {
		if !d.WatchOnly {
			return fmt.Errorf("指定群組須先勾選僅自選股")
		}
		if len(d.WatchGroupIDs) == 0 || len(d.WatchGroupIDs) > 50 {
			return fmt.Errorf("請至少選擇一個群組，最多50組")
		}
	}
	if !ValidCapitalTiers(d.CapitalTiers) {
		return fmt.Errorf("股本級距無效")
	}
	if len(d.Markets) == 0 || len(d.Markets) > 3 || len(d.Symbols) > 5000 {
		return fmt.Errorf("請選擇市場；指定標的最多5000檔")
	}
	for _, m := range d.Markets {
		if m != "twse" && m != "tpex" && m != "emerging" {
			return fmt.Errorf("市場不正確")
		}
	}
	for _, s := range d.Symbols {
		if len(s) == 0 || len(s) > 12 {
			return fmt.Errorf("股票代號不正確")
		}
	}
	if d.Pine != nil {
		return d.Pine.Validate()
	}
	n := 0
	if e := validateConditionOf(d.Condition, 0, &n, true); e != nil {
		return e
	}
	if e := d.validateTexts(); e != nil {
		return e
	}
	if e := noPositionFields(d.Condition); e != nil {
		return e
	}
	if e := intradayFieldsNow(d.Condition, false); e != nil {
		return e
	}
	if e := intradayOperandNow(d.Sort, false); e != nil {
		return e
	}
	if d.SortCapital {
		return nil
	}
	if f, _ := FieldByID(d.Sort.Field); f.Position {
		return fmt.Errorf("%s只能用在策略的停利、停損條件", f.Name)
	}
	if e := validateOperand(d.Sort); e != nil {
		return e
	}
	if operandType(d.Sort) != "number" {
		return fmt.Errorf("排序須為數值欄位")
	}
	return nil
}
func validateHornLookback(n int) error {
	if n != 0 && n != 60 && n != 120 {
		return fmt.Errorf("P2 喇叭回看請選 60 或 120 根")
	}
	return nil
}

// PineScreenDate is ScreenDate for a Pine screen, which may also scan the
// current trading day from 09:00 (user, 2026-12-08: intraday Pine screening).
// The day's daily bar is then the forming one built from the live quotes
// (web/src/pine-data.ts), and minute requests read the day's sampled bars.
// Screens on official data keep waiting for the day's official update.
func PineScreenDate(ctx context.Context, s *store.Store, requested string, now time.Time) (string, error) {
	now = now.In(store.TaipeiNow().Location())
	today := now.Format("2006-01-02")
	if requested != today || now.Hour() < 9 {
		return ScreenDate(ctx, s, requested)
	}
	var closed bool
	if e := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1::date)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND market='all' AND NOT is_open)
 OR (EXTRACT(ISODOW FROM $1::date)>=6 AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND is_open))`, today).Scan(&closed); e != nil {
		return "", e
	}
	if closed {
		return "", fmt.Errorf("今天休市，沒有盤中行情可以掃描")
	}
	return today, nil
}

// IntradayScreenDate is the day a live 快速選股 (今天盤中) judges: today,
// a trading day, from 09:00 until its official day data is in; the live
// quotes must be current (intraday-fields-v1).
func IntradayScreenDate(ctx context.Context, s *store.Store, now time.Time) (string, error) {
	now = now.In(store.TaipeiNow().Location())
	today := now.Format("2006-01-02")
	if now.Hour() < 9 {
		return "", fmt.Errorf("今天盤中選股從 09:00 開盤後開始")
	}
	var closed, official bool
	var quoted *time.Time
	if e := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM market_holidays WHERE date=$1::date)
 OR EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND market='all' AND NOT is_open)
 OR (EXTRACT(ISODOW FROM $1::date)>=6 AND NOT EXISTS(SELECT 1 FROM calendar WHERE date=$1::date AND is_open)),
 EXISTS(SELECT 1 FROM prices WHERE date=$1::date),
 (SELECT max(source_time) FROM realtime_quotes WHERE trading_date=$1::date)`, today).Scan(&closed, &official, &quoted); e != nil {
		return "", e
	}
	switch {
	case closed:
		return "", fmt.Errorf("今天休市，沒有盤中行情可以選股")
	case official:
		return "", fmt.Errorf("今天的正式日資料已匯入，請改用「最新正式資料日」")
	case quoted == nil:
		return "", fmt.Errorf("還沒有今天的即時報價，請稍後再試")
	case now.Hour()*60+now.Minute() <= 13*60+30 && now.Sub(*quoted) > 90*time.Second:
		return "", fmt.Errorf("即時報價暫停，無法盤中選股")
	}
	return today, nil
}

func ScreenDate(ctx context.Context, s *store.Store, requested string) (string, error) {
	var date string
	if requested == "" {
		e := s.DB.QueryRow(ctx, `SELECT coalesce(max(date)::text,'') FROM prices`).Scan(&date)
		if e != nil {
			return "", e
		}
		if date == "" {
			return "", fmt.Errorf("尚無正式行情")
		}
		return date, nil
	}
	if e := CheckRange(requested, requested); e != nil {
		return "", e
	}
	e := s.DB.QueryRow(ctx, `SELECT coalesce(max(date)::text,'') FROM (SELECT date FROM calendar WHERE is_open AND date<=$1::date UNION SELECT date FROM prices WHERE date<=$1::date)d`, requested).Scan(&date)
	if e != nil {
		return "", e
	}
	if date == "" {
		return "", fmt.Errorf("指定日期以前沒有交易日資料")
	}
	return date, nil
}

// ScreenRecentDays are the fixed spans a screening can take back from the
// latest market day: that many trading days, the latest included.
var ScreenRecentDays = []int{5, 10, 20, 30, 60, 90, 120}

// ScreenRecentDates are the n trading days up to the latest market day with
// formal prices, oldest first, chosen as ScreenDates chooses a range's days.
func ScreenRecentDates(ctx context.Context, s *store.Store, n int) ([]string, error) {
	if !slices.Contains(ScreenRecentDays, n) {
		return nil, fmt.Errorf("固定天數須為 5、10、20、30、60、90 或 120 個交易日")
	}
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM (
		SELECT date FROM calendar WHERE is_open
		UNION SELECT date FROM prices p WHERE NOT EXISTS (SELECT 1 FROM calendar c WHERE c.date=p.date)
	) d WHERE date <= (SELECT max(date) FROM prices) ORDER BY d.date DESC LIMIT $1`, n)
	if err != nil {
		return nil, err
	}
	dates, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err == nil && len(dates) == 0 {
		return nil, fmt.Errorf("尚無正式行情")
	}
	slices.Reverse(dates)
	return dates, err
}

type screenQuery interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func ScreenDates(ctx context.Context, s *store.Store, start, end string) ([]string, error) {
	if !validDate(start) || !validDate(end) || start > end {
		return nil, fmt.Errorf("請填寫有效的起日與迄日，起日須早於或等於迄日")
	}
	if end > store.TaipeiNow().Format("2006-01-02") {
		return nil, fmt.Errorf("選股迄日不可晚於今天")
	}
	dates, err := screenedDays(ctx, s, start, end)
	if err == nil && len(dates) == 0 {
		return nil, fmt.Errorf("所選區間沒有可用的交易日")
	}
	return dates, err
}

// screenedDays are the trading days from start to end that have official
// prices or come before the last that has.
func screenedDays(ctx context.Context, s *store.Store, start, end string) ([]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT date::text FROM (
		SELECT date FROM calendar WHERE is_open AND date BETWEEN $1 AND $2
		UNION SELECT date FROM prices p WHERE date BETWEEN $1 AND $2
		AND NOT EXISTS (SELECT 1 FROM calendar c WHERE c.date=p.date)
	) d WHERE date <= (SELECT max(date) FROM prices) ORDER BY d.date`, start, end)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// universeSQL are the stocks in the scope of a screening on a day ($1), or the
// one of them asked for ($10; stockScope).
const universeSQL = `SELECT jsonb_build_object('symbol',i.symbol,'name',i.name,'market',coalesce(mp.market,p.market,i.market),'paid_capital',c.paid_capital,'capital_tier',c.capital_tier,'capital_date',c.capital_date,'kind',i.kind,'listed',coalesce(i.listed_on::text,''),'delisted',coalesce(i.delisted_on::text,'')) FROM instruments i
 LEFT JOIN LATERAL capital_at(i.symbol,i.kind,$1::date) c ON true
 LEFT JOIN LATERAL(SELECT market FROM market_periods WHERE symbol=i.symbol AND from_date<=$1::date AND (to_date IS NULL OR to_date>=$1::date) ORDER BY from_date DESC LIMIT 1)mp ON true
 LEFT JOIN LATERAL(SELECT market FROM prices WHERE (mp.market IS NULL OR i.listed_on IS NULL) AND symbol=i.symbol AND date<=$1::date ORDER BY date DESC LIMIT 1)p ON true
 WHERE ($10::text IS NULL OR i.symbol=$10) AND i.kind IN ('stock','etf') AND (cardinality($2::text[])=0 OR i.symbol=ANY($2)) AND ($3 OR i.kind<>'etf')
 AND ($8::bigint IS NULL OR EXISTS (SELECT 1 FROM screening_results parent WHERE parent.run_id=$8 AND parent.date=$1::date AND parent.status='matched' AND parent.symbol=i.symbol))
 AND (coalesce(mp.market,p.market,i.market)=ANY($4) OR ($3 AND i.kind='etf' AND coalesce(mp.market,p.market,i.market)='etf'))
 AND (coalesce(cardinality($7::text[]),0)=0 OR c.capital_tier=ANY($7))
 AND (NOT $5 OR CASE WHEN $9::bigint[] IS NULL THEN EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=i.symbol AND w.user_id=$6)
 ELSE EXISTS(SELECT 1 FROM watchlist_group_members m WHERE m.user_id=$6 AND m.symbol=i.symbol AND m.group_id=ANY($9)) END)
 AND (cardinality($2::text[])>0 OR ((i.listed_on IS NULL OR i.listed_on<=$1::date) AND (i.delisted_on IS NULL OR i.delisted_on>$1::date) AND (i.listed_on IS NOT NULL OR p.market IS NOT NULL OR $1::date>=(SELECT max(date) FROM prices)))) ORDER BY i.symbol`

// ScreenUniverse lists the stocks a day's screening goes through. A range asks
// for every one of its days, so the last price is looked up only where it
// decides something: the market without a period, or a listing without a date.
func ScreenUniverse(ctx context.Context, db screenQuery, d ScreenDefinition, date string, uid int64, parentRunID *int64) ([]Instrument, error) {
	if d.Symbols == nil {
		d.Symbols = []string{}
	}
	rows, e := db.Query(ctx, universeSQL, date, d.Symbols, d.IncludeETF, d.Markets, d.WatchOnly, uid, d.CapitalTiers, parentRunID, d.WatchGroupIDs, nil)
	if e != nil {
		return nil, e
	}
	out, e := pgx.CollectRows(rows, pgx.RowTo[Instrument])
	if e != nil {
		return nil, e
	}
	if parentRunID == nil && !d.WatchOnly && len(d.CapitalTiers) == 0 {
		seen := make(map[string]bool, len(out))
		for _, inst := range out {
			seen[inst.Symbol] = true
		}
		for _, sym := range d.Symbols {
			if !seen[sym] {
				out = append(out, Instrument{Symbol: sym, Name: sym, Market: "unknown"})
				seen[sym] = true
			}
		}
	}
	return out, nil
}

// ResultOperands lists the distinct condition and sorting inputs in display order.
func (d ScreenDefinition) ResultOperands() []Operand {
	var operands []Operand
	seen := map[string]bool{}
	var collect func(Condition)
	collect = func(c Condition) {
		for _, o := range []Operand{c.Left, c.Right} {
			if o.Field == "" {
				continue
			}
			key, _ := json.Marshal(o)
			if !seen[string(key)] {
				seen[string(key)] = true
				operands = append(operands, o)
			}
		}
		for _, child := range c.Children {
			collect(child)
		}
	}
	collect(d.Condition)
	if !d.SortCapital {
		collect(Condition{Left: d.Sort})
	}
	return operands
}

// dropStockFields takes the fields a fund has none of off its bars.
func dropStockFields(bars []Bar) {
	for j := range bars {
		for _, f := range Fields {
			if f.StockOnly {
				delete(bars[j].Values, f.ID)
			}
		}
	}
}

func ScreenEvaluate(d ScreenDefinition, input Input, date string) map[string]any {
	// A screening with 盤中價 fields judges the date at their time: every
	// other field reads the trading day before (intraday-fields-v1).
	return screenEvaluate(d, input, date, d.HasIntraday())
}

// screenEvaluate judges d on date; intraday views the day before with the
// date's 盤中價 values. A live notification rule instead reads them from
// today's provisional bar (LiveEvaluate).
func screenEvaluate(d ScreenDefinition, input Input, date string, intraday bool) map[string]any {
	values := map[string]any{}
	missing := []string{}
	i := -1
	for j := range input.Daily {
		if input.Daily[j].Date == date {
			i = j
		}
	}
	applicable := input.Instrument.Market != "unknown" && (input.Instrument.Listed == "" || input.Instrument.Listed <= date) && (input.Instrument.Delisted == "" || input.Instrument.Delisted > date)
	if !applicable {
		missing = append(missing, "不在指定日期或股票範圍內")
	}
	if i < 0 {
		input.Daily = append(input.Daily, Bar{Date: date, Key: date, Gap: true, Values: values})
		i = len(input.Daily) - 1
		if !intraday {
			missing = append(missing, "該日行情缺漏，不使用其他日期替代")
		}
	}
	if !applicable {
		input.Daily[i].Values = values
	}
	if input.Instrument.Kind == "etf" {
		dropStockFields(input.Daily)
	}
	values = input.Daily[i].Values
	input.Daily[i].Texts = input.Texts
	bars, k := input.Daily, i
	if intraday {
		bars, k = intradayView(input.Daily, date, input.Intraday[date], input.IntradayInfo[date])
	}
	exp := Evaluate(d.Condition, bars, k)
	status := "unknown"
	if applicable && exp.Result != nil {
		if *exp.Result {
			status = "matched"
		} else {
			status = "unmatched"
		}
	}
	var visit func(Explanation)
	visit = func(x Explanation) {
		if x.Reason != "" && x.Reason != notCalculated {
			missing = append(missing, x.Reason)
		}
		for _, c := range x.Children {
			visit(c)
		}
	}
	visit(exp)
	operands := []map[string]any{}
	for _, o := range d.ResultOperands() {
		f, _ := FieldByID(o.Field)
		value := Value(bars, k, o)
		operands = append(operands, map[string]any{"operand": o, "value": value, "unit": f.Unit, "info": operandInfo(bars, k, o)})
		if value == nil {
			name := f.Name
			if f.Intraday {
				name += "（" + intradayText(o.At) + "）"
			}
			reason := name + "：" + operandMissingReason(bars, k, o)
			if f.Frequency == "published" {
				reason = f.Name + "：到這一天還沒有已公開的資料"
			}
			if !f.Implemented {
				reason = f.Name + "：尚未完成資料介接"
			}
			missing = append(missing, reason)
		}
	}
	if input.Instrument.Kind == "etf" {
		for key := range NeededFields(d.Research()) {
			f, _ := FieldByID(key)
			if f.StockOnly {
				missing = append(missing, f.Name+"：ETF 不適用")
			}
		}
	}
	var sortValue any
	if d.SortCapital {
		if input.Instrument.PaidCapital != nil {
			sortValue = *input.Instrument.PaidCapital
		}
	} else {
		sortValue = Value(bars, k, d.Sort)
	}
	if sortValue == nil {
		missing = append(missing, "排序欄位資料缺漏，置於清單末尾")
	}
	revisions := map[string]any{}
	for _, b := range input.Daily {
		revisions[b.Date] = b.Revision
	}
	version := input.Engine
	if version == "" {
		version = EngineVersion
	}
	result := map[string]any{"paid_capital": input.Instrument.PaidCapital, "capital_date": input.Instrument.CapitalDate, "capital_tier": input.Instrument.CapitalTier, "symbol": input.Instrument.Symbol, "name": input.Instrument.Name, "market": input.Instrument.Market, "kind": input.Instrument.Kind, "date": date, "status": status, "close": values["close"], "change_rate": values["change_rate"], "volume_lots": values["volume_lots"], "amount": values["amount"], "values": values, "operands": operands, "explanation": exp, "missing": missing, "sort_value": sortValue, "revisions": revisions, "sources": summarizeSources(input.Sources), "evaluated_at": time.Now(), "engine_version": version}
	if scripts := d.TextScripts(); len(scripts) > 0 {
		// A stock the other conditions leave open waits for its scripts; one
		// without the day's price has no candle of the day to write on.
		if status == "unknown" && applicable && !input.Daily[i].Gap && !input.Daily[i].Untraded {
			if waits := input.lacks(scripts); len(waits) > 0 {
				result["waits"] = waits
			}
		}
		result["texts"] = input.textResults(d.Condition, scripts)
	}
	if intraday {
		if k < len(bars) && bars[k].Date != date {
			result["daily_from"] = bars[k].Date
		}
		if input.Daily[i].Gap || input.Daily[i].Untraded {
			// Today before its official day: the live price stands in.
			live := input.Intraday[date]
			result["close"], result["change_rate"], result["volume_lots"], result["amount"] = live["intraday_price@latest"], live["intraday_change@latest"], live["intraday_volume_lots@latest"], nil
		}
	}
	return result
}
