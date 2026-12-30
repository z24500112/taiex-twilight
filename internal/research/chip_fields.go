package research

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/store"
)

const LegacyEngineVersion = "research-v1"

// Shared with every research field family to match the chart windows.
var chipPeriods = []int{1, 5, 10, 20, 30}

type chipField struct {
	Participant string
	Period      int
	Capital     bool
}

func chipFieldByID(id string) (chipField, bool) {
	for _, name := range []string{"foreign", "trust", "broker"} {
		for _, n := range chipPeriods {
			if id == fmt.Sprintf("%s_net_lots%d", name, n) {
				return chipField{name, n, false}, true
			}
			if id == fmt.Sprintf("%s_capital%d", name, n) {
				return chipField{name, n, true}, true
			}
		}
	}
	return chipField{}, false
}

// chipPeriod is how many days a chip field counts, its own day included.
func chipPeriod(id string) int {
	if f, ok := chipFieldByID(id); ok {
		return f.Period
	}
	if f, ok := wholeChipFieldByID(id); ok {
		return f.Period
	}
	n, _, _ := intervalField(id)
	return max(n, 1)
}

func supportedEngine(version string) bool {
	return usesChartVolume(version) || version == IntervalEngineVersion || version == HolderEngineVersion || version == ChipEngineVersion || version == LegacyEngineVersion
}

func usesChartVolume(version string) bool {
	return usesWholeChips(version) || version == VolumeEngineVersion
}

func usesWholeChips(version string) bool {
	return p2Horns(version) || version == LegacyHornEngineVersion || version == WholeChipEngineVersion
}

// Stored with results so a historical explanation retains its effective shares,
// missing dates and source revisions, even after the underlying data changes.
type ChipFieldInfo struct {
	Rounding            string                   `json:"rounding,omitempty"`
	SharesSource        *string                  `json:"shares_source,omitempty"`
	Ranking             *analysis.BrokerInterval `json:"ranking,omitempty"`
	StatDate            string                   `json:"stat_date,omitempty"`
	PreviousStatDate    string                   `json:"previous_stat_date,omitempty"`
	PublicationVerified *bool                    `json:"publication_verified,omitempty"`
	Note                string                   `json:"note,omitempty"`
	Date                string                   `json:"date"`
	From                string                   `json:"from"`
	Period              int                      `json:"period"`
	Status              string                   `json:"status"`
	Reason              string                   `json:"reason,omitempty"`
	MissingDates        []string                 `json:"missing_dates"`
	SharesDate          *string                  `json:"shares_date,omitempty"`
	Issued              *float64                 `json:"issued_shares,omitempty"`
	Sources             []string                 `json:"sources"`
	Revision            int64                    `json:"revision"`
	Algorithm           string                   `json:"algorithm"`
}

func chipDays(rows []map[string]any) []analysis.ChipDay {
	ptr := func(v any) *float64 {
		if n, ok := num(v); ok {
			return &n
		}
		return nil
	}
	str := func(v any) *string {
		if v == nil {
			return nil
		}
		s := text(v)
		return &s
	}
	days := make([]analysis.ChipDay, 0, len(rows))
	for _, r := range rows {
		days = append(days, analysis.ChipDay{Volume: ptr(r["volume"]), Date: text(r["date"]), HasPrice: r["has_price"] == true, Foreign: ptr(r["foreign_net"]), Trust: ptr(r["trust_net"]), Broker: ptr(r["broker_net"]), Issued: ptr(r["issued"]), SharesDate: str(r["shares_date"]), SharesSource: str(r["shares_source"]), InstitutionSource: str(r["institution_source"]), BrokerSource: str(r["broker_source"]), ConfirmedNoTrades: r["confirmed_zero"] == true, Revision: int64(number(r["revision"]))})
		d := &days[len(days)-1]
		d.ForeignBuy, d.ForeignSell = ptr(r["foreign_buy"]), ptr(r["foreign_sell"])
		d.TrustBuy, d.TrustSell = ptr(r["trust_buy"]), ptr(r["trust_sell"])
	}
	return days
}

func chipReason(status string, dates []string) string {
	switch status {
	case "new_listing":
		return "新掛牌，尚未累積完整交易日期間"
	case "insufficient_history":
		return "已載入交易日不足計算期間"
	case "missing_data":
		return "期間缺少正式行情或籌碼資料：" + strings.Join(dates, "、")
	case "missing_shares":
		return "截止日期缺少有效歷史發行股數"
	case "not_applicable":
		return "此標的不適用公司股本比例"
	}
	return ""
}

func applyChipFields(bars []Bar, days []analysis.ChipDay, inst Instrument, want *wanted) {
	byDate := make(map[string]int, len(bars))
	for i := range bars {
		byDate[bars[i].Date] = i
	}
	for _, p := range analysis.DeriveChipHistoryPeriods(days, inst.Kind, inst.Listed, chipPeriods) {
		i, ok := byDate[p.Date]
		if !ok {
			continue
		}
		b := &bars[i]
		b.FieldInfo = map[string]ChipFieldInfo{}
		for _, actor := range []struct {
			name    string
			windows []analysis.ChipWindow
		}{{"foreign", p.Foreign}, {"trust", p.Trust}, {"broker", p.Broker}} {
			for _, w := range actor.windows {
				for _, capital := range []bool{false, true} {
					id := numbered(actor.name+"_net_lots", w.Period)
					if capital {
						id = numbered(actor.name+"_capital", w.Period)
					}
					if !want.has(i, id) {
						continue
					}
					value, status := w.NetShares, w.Status
					if capital {
						value = w.Ratio
						if inst.Kind != "stock" {
							status = "not_applicable"
						}
					}
					b.Values[id] = nil
					if value != nil {
						n := *value
						if !capital {
							n /= 1000
							status = "complete"
						}
						b.Values[id] = n
					}
					info := ChipFieldInfo{Date: p.Date, From: w.From, Period: w.Period, Status: status, Reason: chipReason(status, w.MissingDates), MissingDates: w.MissingDates, Sources: w.Sources, Revision: w.Revision, Algorithm: analysis.ChipHistoryVersion}
					if capital {
						info.SharesDate = p.SharesDate
						info.Issued = p.Issued
						if p.SharesSource != nil {
							info.Sources = append(append([]string{}, info.Sources...), *p.SharesSource)
						}
					}
					b.FieldInfo[id] = info
				}
			}
		}
	}
}

func operandInfo(bars []Bar, i int, o Operand) *ChipFieldInfo {
	i -= o.Lag
	if i < 0 || i >= len(bars) || growthFields[o.Field] > 0 {
		// What a growth of revenue has is why it has none, the Reason.
		return nil
	}
	if info, ok := bars[i].FieldInfo[operandKey(o)]; ok {
		return &info
	}
	if info, ok := bars[i].FieldInfo[o.Field]; ok {
		return &info
	}
	return nil
}

func operandMissingReason(bars []Bar, i int, o Operand) string {
	if o.Field == "" {
		return ""
	}
	i -= o.Lag
	if i < 0 || i >= len(bars) {
		return "計算期間不足"
	}
	start := i
	if o.Aggregate != "" {
		start = i - max(1, o.Window) + 1
	}
	if start < 0 {
		return "期間運算暖機資料不足"
	}
	for j := start; j <= i; j++ {
		if info, ok := bars[j].FieldInfo[operandKey(o)]; ok && info.Reason != "" {
			return info.Reason
		}
		if info, ok := bars[j].FieldInfo[o.Field]; ok && info.Reason != "" {
			return info.Reason
		}
	}
	return "必要欄位缺漏或尚未公布"
}

// Check the same windows as chart/preview without downloading supplemental data.
// pauseWindows tells the windows a backtest goes on past without a value: those
// that lack nothing but days the stock was suspended, traded odd lots alone or
// had left the exchange, and those of a stock listed within the range. The
// marks are the ones the backtest itself goes by (suspensionWindow). A window
// with any other day missing is a gap.
type pauseWindows struct {
	days map[string]bool
	// brokerless are the days the source has no 主力 of the stock, which a
	// backtest goes on past as well.
	brokerless map[string]bool
	// listed is the listing date of a stock listed within the range.
	listed string
}

// loadPauseWindows reads the marks of the stock whose price rows are rows. A
// day of odd lots alone has a close of 0; one without a close lacks its price.
func loadPauseWindows(ctx context.Context, s *store.Store, d Definition, inst Instrument, rows []map[string]any, start, end, version string) (pauseWindows, error) {
	out, priced := pauseWindows{days: map[string]bool{}, brokerless: map[string]bool{}}, map[string]bool{}
	for _, r := range rows {
		priced[text(r["date"])] = r["close"] != nil
	}
	in, err := LoadVersion(ctx, s, d, inst, start, end, version)
	if err != nil {
		return out, err
	}
	for _, b := range in.Daily {
		if b.Values["suspended"] == true || b.Values[pausedMark] == true || b.Values["terminated"] == true || untraded(b) && priced[b.Date] {
			out.days[b.Date] = true
		}
		if b.Values[brokerlessMark] == true && priced[b.Date] {
			out.brokerless[b.Date] = true
		}
	}
	if newListings(version) && listedAt(inst.Listed, in.Daily) {
		out.listed = inst.Listed
	}
	return out, nil
}

func (p pauseWindows) covers(id string, info ChipFieldInfo) bool {
	listing := info.Status == "new_listing" && p.listed != ""
	for _, date := range info.MissingDates {
		if !p.days[date] && !(listing && date < p.listed) && !(p.brokerless[date] && brokerField(id)) {
			return false
		}
	}
	return listing || info.Status == "missing_data" && len(info.MissingDates) > 0
}

func inspectChipFields(ctx context.Context, s *store.Store, d Definition, stocks []Instrument, start, end, version string) ([]Missing, error) {
	fields := []string{}
	for id := range NeededFields(d) {
		_, _, interval := intervalField(id)
		_, whole := wholeChipFieldByID(id)
		if _, ok := chipFieldByID(id); ok || interval || whole {
			fields = append(fields, id)
		}
	}
	sort.Strings(fields)
	out := []Missing{}
	if len(fields) == 0 {
		return out, nil
	}
	from, _ := time.Parse("2006-01-02", start)
	for _, inst := range stocks {
		queryInstrument := inst
		queryInstrument.Listed = ""
		rows, err := loadCoreRows(ctx, s, queryInstrument, from.AddDate(0, 0, -2000).Format("2006-01-02"), end)
		if err != nil {
			return nil, err
		}
		days := chipDays(rows)
		bars := make([]Bar, len(days))
		for i, day := range days {
			bars[i] = Bar{Date: day.Date, Values: map[string]any{}}
		}
		applyChipFields(bars, days, inst, nil)
		if needsWholeChips(d, false) {
			applyWholeInstitutionFields(bars, days, inst)
		}
		if needsInterval(d) {
			if _, err = loadIntervalFieldsRounded(ctx, dbSource{s}, bars, days, inst, needsWholeChips(d, true)); err != nil {
				return nil, err
			}
		}
		var pauses *pauseWindows
		for _, id := range fields {
			f, _ := FieldByID(id)
			miss := Missing{Symbol: inst.Symbol, Dataset: "每日籌碼指標"}
			period, emerging := chipPeriod(id), -1
			for i, b := range bars {
				if text(rows[i]["market"]) == "emerging" {
					emerging = i
				}
				if b.Date < start || b.Date > end || (inst.Listed != "" && b.Date < inst.Listed) {
					continue
				}
				j := i
				if d.Type == "intraday" {
					j--
				}
				if j >= 0 && bars[j].Values[id] != nil {
					continue
				}
				// Before its listing a stock is not traded, and the first days
				// after it count the days before: it is not entered on them.
				if emerging >= 0 && j-emerging < period {
					continue
				}
				if j >= 0 && corporateTerms(version) && d.Type != "intraday" {
					if pauses == nil {
						p, err := loadPauseWindows(ctx, s, d, inst, rows, start, end, version)
						if err != nil {
							return nil, err
						}
						pauses = &p
					}
					if pauses.covers(id, bars[j].FieldInfo[id]) {
						continue
					}
				}
				if miss.Count == 0 {
					miss.Start = b.Date
					miss.Reason = f.Name + "：計算期間不足"
					if j >= 0 {
						miss.Reason = f.Name + "：" + bars[j].FieldInfo[id].Reason
					}
				}
				miss.End = b.Date
				miss.Count++
			}
			if miss.Count > 0 {
				out = append(out, miss)
			}
		}
	}
	return out, nil
}

// p2Horns: the P2 horn lookback and its own technical history, from research-v8.
func p2Horns(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion || version == ConditionSetEngineVersion || version == ListingEngineVersion || version == CorporateEngineVersion || version == UntradedEngineVersion || version == SuspensionEngineVersion || version == P2HornEngineVersion
}

// suspensionWindows: from research-v9 a backtest skips, rather than stops at,
// a stock whose conditions a trading suspension leaves without a value.
func suspensionWindows(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion || version == ConditionSetEngineVersion || version == ListingEngineVersion || version == CorporateEngineVersion || version == UntradedEngineVersion || version == SuspensionEngineVersion
}

// untradedDays: from research-v10 a day without regular-session trades is
// a suspended day to a backtest.
func untradedDays(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion || version == ConditionSetEngineVersion || version == ListingEngineVersion || version == CorporateEngineVersion || version == UntradedEngineVersion
}

// corporateActions: from research-v11 a held stock's stock dividend, par-value
// change and cash capital reduction are applied, not a stop.
func corporateActions(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion || version == ConditionSetEngineVersion || version == ListingEngineVersion || version == CorporateEngineVersion
}

// newListings: from research-v12 a stock listed within the range is not
// entered while its conditions read back past its listing.
func newListings(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion || version == ConditionSetEngineVersion || version == ListingEngineVersion
}

// conditionSets: from research-v13 a strategy trades by all of its condition
// sets.
func conditionSets(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion || version == ConditionSetEngineVersion
}

// exitConditions: from research-v14 a set's take-profit and stop-loss
// conditions decide a held stock's sale.
func exitConditions(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion || version == ExitConditionEngineVersion
}

// screenedPool: from research-v15 a pool may follow a 快速選股 template.
func screenedPool(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion || version == ScreenedPoolEngineVersion
}

// holdAndAdd: from research-v16 a set's hold and add conditions decide.
func holdAndAdd(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion || version == HoldAddEngineVersion
}

// delistingDays: from research-v17 a stock's delisting day is not missing
// data.
func delistingDays(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion || version == DelistingEngineVersion
}

// marketIndex: from research-v18 a condition may read the market indices'
// fields.
func marketIndex(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion || version == MarketIndexEngineVersion
}

// intradayConditions: from research-v19 a strategy's conditions may read the
// 盤中價 fields; one that does is judged at its time on the day, every other
// field from the trading day before, and fills the minute after.
func intradayConditions(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion || version == IntradayConditionsEngineVersion
}

// filingDeadlines: from research-v20 the figures companies announce count
// from their filing deadline.
func filingDeadlines(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion || version == FilingDeadlinesEngineVersion
}

// recentBars: from research-v21 a held stock's conditions read the bars before
// its purchase, those from before the backtest's first day too.
func recentBars(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion || version == RecentBarsEngineVersion
}

// oddLotDays: from research-v22 a day of odd lots or a block trade only is
// passed over by a screening's indicators.
func oddLotDays(version string) bool {
	return version == EngineVersion || version == OddLotDaysEngineVersion
}

// corporateTerms: from research-v23 a held stock's stock dividend, split and
// capital reduction are applied on the terms of their day.
func corporateTerms(version string) bool {
	return version == EngineVersion
}
