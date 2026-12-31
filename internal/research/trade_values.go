package research

import (
	"context"
	"sort"
	"strconv"
	"sync"
	"time"

	"twstock/internal/store"
)

// TradeValueFields are what a stock's days of a backtest's trades can show
// (user, 2026-12-31: 布林位階, 月線斜率 and the like beside each round trip):
// fields of 快速選股, each at its own standard period.
var TradeValueFields = []string{
	"boll_position", "ma20_slope", "bandwidth_lower", "bandwidth", "k", "d", "rsi", "osc", "bias", "change_rate", "volume_ratio",
	"foreign_capital5", "trust_capital5", "broker_capital5", ForeignTrustID(5, false), "trust_days",
	"revenue_yoy", "per", "market_value", "amount",
	"large_holder_change400", "large_holder_change1000", "margin_change",
}

// TradeValuesVersion is what the values are worked out by.
const TradeValuesVersion = "trade-values-v1/" + EngineVersion

// TradeValues are the fields' values of each stock on each day a trade was
// decided on, and of the stocks still held on the backtest's last day.
type TradeValues struct {
	Fields []string `json:"fields"`
	// Last is the backtest's last day.
	Last string `json:"last"`
	// Values are by the stock and the signal as the trade has it
	// ("2330|2026-01-05"), or the last day; one a field has none of is null.
	Values map[string][]*float64 `json:"values"`
	// Blank: some are null.
	Blank bool `json:"-"`
}

// tradeValueDefinition reads the fields, as a screening of them does.
func tradeValueDefinition() Definition {
	c := Condition{Op: "and"}
	for _, field := range TradeValueFields {
		c.Children = append(c.Children, Condition{Op: "gt", Left: Operand{Field: field}, Right: Operand{Value: 0.}})
	}
	return ScreenDefinition{Markets: []string{"twse", "tpex"}, IncludeETF: true, Condition: c, Sort: Operand{Field: "amount"}}.Research()
}

// TradeValueKey is where TradeValues has a stock's day.
func TradeValueKey(symbol, signal string) string { return symbol + "|" + signal }

// signalDay is the day whose close a signal was decided on, among the
// trading days in order: its own, or the one before when it came at a time
// within the day (盤中價 conditions, 當沖), whose close nobody knew then.
func signalDay(days []string, signal string) string {
	if len(signal) == len(time.DateOnly) {
		return signal
	}
	if len(signal) < len(time.DateOnly) {
		return ""
	}
	i := sort.SearchStrings(days, signal[:len(time.DateOnly)])
	if i == 0 {
		return ""
	}
	return days[i-1]
}

// TradeValuesOf works out the values of a backtest's round trips and open
// positions, those 快速選股 has of the day. A stock's range is computed once,
// and read no further than its days need (tradeSource). workers stocks are
// computed at once; progress is told as each is done.
func TradeValuesOf(ctx context.Context, s *store.Store, a BacktestAnalysis, workers int, progress func(done, total int)) (TradeValues, error) {
	out := TradeValues{Fields: TradeValueFields, Values: map[string][]*float64{}}
	if len(a.Series) == 0 {
		return out, nil
	}
	out.Last = a.Series[len(a.Series)-1].Date
	// The signals of each stock.
	signals := map[string]map[string]bool{}
	want := func(symbol, signal string) {
		if signals[symbol] == nil {
			signals[symbol] = map[string]bool{}
		}
		signals[symbol][signal] = true
	}
	first := out.Last
	for _, t := range a.RoundTrips {
		want(t.Symbol, t.Signal)
		want(t.Symbol, t.ExitSignal)
		first = min(first, t.Signal)
	}
	for _, p := range a.Open {
		want(p.Symbol, p.Signal)
		want(p.Symbol, out.Last)
		first = min(first, p.Signal)
	}
	if len(signals) == 0 {
		return out, nil
	}
	from, err := time.Parse(time.DateOnly, first[:len(time.DateOnly)])
	if err != nil {
		return out, err
	}
	days, err := screenedDays(ctx, s, from.AddDate(0, 0, -30).Format(time.DateOnly), out.Last)
	if err != nil {
		return out, err
	}
	symbols := make([]string, 0, len(signals))
	for symbol := range signals {
		symbols = append(symbols, symbol)
	}
	sort.Strings(symbols)
	definition := tradeValueDefinition()
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	var mu sync.Mutex
	var wg sync.WaitGroup
	done, queue := 0, make(chan string)
	for range max(workers, 1) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for symbol := range queue {
				byDay := map[string][]string{}
				for signal := range signals[symbol] {
					day := signalDay(days, signal)
					byDay[day] = append(byDay[day], signal)
				}
				values, err := stockDayValues(ctx, s, definition, symbol, byDay)
				if err != nil {
					stop(err)
					continue
				}
				mu.Lock()
				for signal := range signals[symbol] {
					row := values[signalDay(days, signal)]
					if row == nil {
						row = make([]*float64, len(TradeValueFields))
					}
					for _, v := range row {
						out.Blank = out.Blank || v == nil
					}
					out.Values[TradeValueKey(symbol, signal)] = row
				}
				done++
				if progress != nil {
					progress(done, len(symbols))
				}
				mu.Unlock()
			}
		}()
	}
	for _, symbol := range symbols {
		if ctx.Err() != nil {
			break
		}
		queue <- symbol
	}
	close(queue)
	wg.Wait()
	if err := context.Cause(ctx); err != nil {
		return out, err
	}
	return out, nil
}

// tradeSource reads what the days asked of a stock's range need: before the
// first, the rows that seed KD, MACD and the others that remember (as a live
// scan does, liveSeedRows), and of the daily and weekly records those near a
// day asked. The bars between the days asked lack them.
type tradeSource struct {
	rangeSource
	asked []string
}

func (tradeSource) seedRows() int { return liveSeedRows }

// tradeRecordDays before a day asked reach the last week of holdings that is
// not too old for it, and the week before that.
const tradeRecordDays = 35

func (r tradeSource) datasetRecords(ctx context.Context, symbol, _ string, datasets []string) ([]map[string]any, error) {
	r.recordsHeld = false
	return r.db.s.JSON(ctx, `SELECT jsonb_build_object('dataset',dataset,'date',date,'record_key',record_key,'revision',revision,'payload',payload) FROM dataset_records
		WHERE symbol=$1 AND dataset=ANY($3) AND date=ANY(ARRAY(SELECT DISTINCT a-n FROM unnest($2::date[]) a, generate_series(0,$4::int) n)) ORDER BY date,dataset,record_key`,
		symbol, r.asked, datasets, tradeRecordDays)
}

// stockDayValues are the fields' values of one stock on each of the days.
func stockDayValues(ctx context.Context, s *store.Store, definition Definition, symbol string, days map[string][]string) (map[string][]*float64, error) {
	dates := make([]string, 0, len(days))
	for day := range days {
		if day != "" {
			dates = append(dates, day)
		}
	}
	if len(dates) == 0 {
		return nil, nil
	}
	sort.Strings(dates)
	scope := ScreenDefinition{Markets: definition.Markets, IncludeETF: true, Symbols: []string{symbol}}
	stock, err := stockScope(ctx, s.DB, scope, symbol, dates, 0)
	if err != nil {
		return nil, err
	}
	// One range for each of the stock's markets.
	spans, keys := map[Instrument][]string{}, []Instrument{}
	for _, day := range stock.days {
		key := loadKey(stock.variants[day.variant])
		if spans[key] == nil {
			keys = append(keys, key)
		}
		spans[key] = append(spans[key], dates[day.date])
	}
	cache, out := newScreenCache(s, symbol, dates[len(dates)-1]), make(map[string][]*float64, len(dates))
	for _, key := range keys {
		asked := spans[key]
		from, to := asked[0], asked[len(asked)-1]
		input, err := load(ctx, s, tradeSource{rangeSource{cache, from}, asked}, definition, key, from, to, true, EngineVersion)
		if err != nil {
			return nil, err
		}
		if key.Kind == "etf" {
			dropStockFields(input.Daily)
		}
		at := make(map[string]int, len(asked))
		for i := range input.Daily {
			at[input.Daily[i].Date] = i
		}
		for _, date := range asked {
			i, ok := at[date]
			if !ok {
				continue
			}
			row := make([]*float64, len(TradeValueFields))
			for k, field := range TradeValueFields {
				if v, ok := num(Value(input.Daily, i, Operand{Field: field})); ok {
					row[k] = ptr(significant(v))
				}
			}
			out[date] = row
		}
	}
	return out, nil
}

// significant is v to eight figures, enough for anything shown.
func significant(v float64) float64 {
	r, _ := strconv.ParseFloat(strconv.FormatFloat(v, 'g', 8, 64), 64)
	return r
}
