package research

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"slices"
	"sort"
	"strings"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/shareaction"
	"twstock/internal/store"
)

type Instrument struct {
	PaidCapital *int64 `json:"paid_capital,omitempty"`
	CapitalDate string `json:"capital_date,omitempty"`
	CapitalTier string `json:"capital_tier,omitempty"`
	Symbol      string `json:"symbol"`
	Name        string `json:"name"`
	Market      string `json:"market"`
	Kind        string `json:"kind"`
	Listed      string `json:"listed"`
	Delisted    string `json:"delisted"`
}
type Event struct {
	Date     string  `json:"date"`
	Kind     string  `json:"kind"`
	PayDate  string  `json:"pay_date"`
	Cash     float64 `json:"cash"`
	Factor   float64 `json:"factor"`
	Evidence any     `json:"evidence"`
	Block    string  `json:"block,omitempty"`
	// Par is the par value of the stock's shares on the event's day where it
	// is not 10 (parValues).
	Par float64 `json:"par,omitempty"`
}
type Input struct {
	Engine     string           `json:"engine_version,omitempty"`
	Instrument Instrument       `json:"instrument"`
	Daily      []Bar            `json:"daily"`
	Minutes    []Bar            `json:"minutes,omitempty"`
	Events     []Event          `json:"events"`
	Sources    []map[string]any `json:"sources"`
	// Intraday are a screening's 盤中價 values by date, keyed as the
	// operands read them, and why each unknown one is (intraday-fields-v1).
	Intraday     map[string]map[string]any           `json:"intraday,omitempty"`
	IntradayInfo map[string]map[string]ChipFieldInfo `json:"intraday_info,omitempty"`
	// Texts are what the scripts of a 快速選股 wrote on the day's candle, by
	// their hash; one not calculated is not there.
	Texts map[string]*ScriptText `json:"-"`
}

func Universe(ctx context.Context, s *store.Store, d Definition, start, end string) ([]Instrument, error) {
	// A JSON null or omitted symbols list means all selected markets, just as
	// an empty list does. pgx encodes a nil slice as SQL NULL, not an empty array.
	if d.Symbols == nil {
		d.Symbols = []string{}
	}
	rows, e := s.JSON(ctx, `SELECT jsonb_build_object('symbol',i.symbol,'name',i.name,'market',i.market,'kind',i.kind,'listed',COALESCE(i.listed_on::text,''),'delisted',COALESCE(i.delisted_on::text,'')) FROM instruments i WHERE i.kind IN ('stock','etf') AND (cardinality($1::text[])=0 OR i.symbol=ANY($1)) AND ($2 OR i.kind<>'etf') AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date BETWEEN $3::date AND $4::date AND p.market=ANY($5)) ORDER BY i.symbol`, d.Symbols, d.IncludeETF, start, end, d.Markets)
	if e != nil {
		return nil, e
	}
	out := []Instrument{}
	for _, r := range rows {
		var v Instrument
		b, _ := json.Marshal(r)
		json.Unmarshal(b, &v)
		out = append(out, v)
	}
	return out, nil
}
func Load(ctx context.Context, s *store.Store, d Definition, inst Instrument, start, end string) (Input, error) {
	return LoadVersion(ctx, s, d, inst, start, end, EngineVersion)
}
func LoadScreen(ctx context.Context, s *store.Store, d Definition, inst Instrument, date string) (Input, error) {
	return LoadScreenVersion(ctx, s, d, inst, date, EngineVersion)
}
func LoadVersion(ctx context.Context, s *store.Store, d Definition, inst Instrument, start, end, version string) (Input, error) {
	return load(ctx, s, dbSource{s}, d, inst, start, end, false, version)
}
func LoadScreenVersion(ctx context.Context, s *store.Store, d Definition, inst Instrument, date, version string) (Input, error) {
	return load(ctx, s, dbSource{s}, d, inst, date, date, true, version)
}

// load reads a stock's rows from src; s answers the reads a screen never makes.
func load(ctx context.Context, s *store.Store, src loadSource, d Definition, inst Instrument, start, end string, screen bool, version string) (Input, error) {
	if !supportedEngine(version) {
		return Input{}, fmt.Errorf("不支援此工作記錄的計算版本")
	}
	input := Input{Engine: version, Instrument: inst, Daily: []Bar{}, Minutes: []Bar{}, Events: []Event{}, Sources: []map[string]any{}}
	from, _ := time.Parse("2006-01-02", start)
	warm := from.AddDate(0, 0, -2000).Format("2006-01-02")
	if screen {
		if !p2Horns(version) {
			d.HornLookback = 0
		}
		lookback := ScreenLookback(d)
		if seeded, ok := src.(seededSource); ok && lookback == 0 {
			// A live notification scan seeds recursive indicators from fewer
			// rows than a screening's 2000 days (live-daily-v1).
			lookback = seeded.seedRows()
		}
		if lookback > 0 {
			fields := NeededFields(d)
			horn := d.HornLookback > 0 && (fields["boll_bull_horn"] || fields["boll_bear_horn"])
			finiteStart, err := src.screenStart(ctx, inst.Symbol, end, lookback, horn, warm)
			if err != nil {
				return input, err
			}
			if finiteStart > warm {
				warm = finiteStart
			}
		}
	}
	queryInstrument := inst
	if version != LegacyEngineVersion {
		queryInstrument.Listed = ""
	}
	rows, e := src.coreRows(ctx, queryInstrument, warm, end)
	if e != nil {
		return input, e
	}
	streak := map[string]float64{}
	sourceDates := map[string][]string{}
	for _, r := range rows {
		date := text(r["date"])
		if inst.Listed != "" && date < inst.Listed {
			continue
		}
		market := text(r["market"])
		if screen && r["source"] != nil {
			sourceDates[text(r["source"])] = append(sourceDates[text(r["source"])], date)
		}
		b := Bar{Key: date, Date: date, Symbol: inst.Symbol, Market: market, Kind: inst.Kind, Open: number(r["open"]), High: number(r["high"]), Low: number(r["low"]), Close: number(r["close"]), Volume: number(r["volume"]), VolumeMissing: r["volume"] == nil, Amount: number(r["amount"]), Revision: int64(number(r["revision"])), Values: map[string]any{}, ConfirmedZero: r["confirmed_zero"] == true}
		b.Gap = b.Close <= 0 && !b.ConfirmedZero
		b.MissingPriceRow = r["has_price"] == false
		if screen && oddLotDays(version) && r["close"] != nil && untraded(b) {
			b.Gap, b.Untraded = false, true
		}
		m := b.Values
		m["market"] = market
		m["amount"] = r["amount"]
		m["issued"] = r["issued"]
		m["shares_date"] = r["shares_date"]
		m["change_rate"] = ratio(number(r["change"]), b.Close-number(r["change"]))
		if r["change"] == nil {
			m["change_rate"] = nil
		}
		m["amplitude"] = ratio(b.High-b.Low, b.Close-number(r["change"]))
		if r["change"] == nil {
			m["amplitude"] = nil
		}
		if inst.Listed != "" {
			t, _ := time.Parse("2006-01-02", inst.Listed)
			t2, _ := time.Parse("2006-01-02", date)
			m["listing_days"] = t2.Sub(t).Hours() / 24
		}
		m["terminated"] = inst.Delisted != "" && date >= inst.Delisted
		for _, name := range []string{"foreign", "trust", "dealer", "broker"} {
			v, ok := num(r[name+"_net"])
			if !ok {
				streak[name] = 0
				continue
			}
			m[name+"_net"] = v
			if v > 0 {
				if streak[name] < 0 {
					streak[name] = 0
				}
				streak[name]++
			} else if v < 0 {
				if streak[name] > 0 {
					streak[name] = 0
				}
				streak[name]--
			} else {
				streak[name] = 0
			}
			m[name+"_days"] = streak[name]
			m[name+"_volume"] = ratio(v, b.Volume)
		}
		input.Daily = append(input.Daily, b)
	}
	// By source, in the same order every time.
	for _, source := range slices.Sorted(maps.Keys(sourceDates)) {
		input.Sources = append(input.Sources, map[string]any{"dataset": "正式日行情", "source": source, "dates": sourceDates[source]})
	}
	// One day of a screening reads little of the days before it.
	var want *wanted
	if screen && start == end {
		want = wantedOf(d, len(input.Daily))
	}
	volumeShares := want.before("foreign_capital5", "trust_capital5", "dealer_capital5", "broker_capital5", "m1", "m5", "m10", "m20", "trust_volume3")
	for i := range input.Daily {
		if !volumeShares && i < want.day() {
			continue
		}
		b := &input.Daily[i]
		for _, n := range []int{1, 3, 5, 10, 20} {
			if i < n-1 {
				continue
			}
			vol := 0.
			validVol := true
			for j := i - n + 1; j <= i; j++ {
				p := input.Daily[j]
				vol += p.Volume
				if p.Gap {
					validVol = false
				}
			}
			for _, name := range []string{"foreign", "trust", "dealer", "broker"} {
				total := 0.
				ok := true
				for j := i - n + 1; j <= i; j++ {
					v, has := num(input.Daily[j].Values[name+"_net"])
					ok = ok && has
					total += v
				}
				if !ok {
					continue
				}
				if n == 5 && inst.Kind != "etf" {
					issued, has := num(b.Values["issued"])
					if has {
						b.Values[name+"_capital5"] = ratio(total, issued)
					}
				}
				if validVol && name == "broker" && (n == 1 || n == 5 || n == 10 || n == 20) {
					b.Values[numbered("m", n)] = ratio(total, vol)
				}
				if validVol && name == "trust" && n == 3 {
					b.Values["trust_volume3"] = ratio(total, vol)
				}
			}
		}
	}
	if version != LegacyEngineVersion {
		// The day's own reach back over the longest of their periods alone.
		counted := rows
		if n := len(rows) - chipPeriods[len(chipPeriods)-1]; n > 0 && !want.chips() {
			counted = rows[n:]
		}
		applyChipFields(input.Daily, chipDays(counted), inst, want)
	}
	if usesWholeChips(version) && needsWholeChips(d, false) {
		applyWholeInstitutionFields(input.Daily, chipDays(rows), inst)
		input.Sources = append(input.Sources, map[string]any{"dataset": "institution_daily_lots", "algorithm": analysis.InstitutionLotVersion, "days": chipDays(rows)})
	}
	if needsForeignTrust(d) {
		if err := applyForeignTrustFields(ctx, src, input.Daily, inst, want); err != nil {
			return input, err
		}
	}
	if screen && needsValuation(d) {
		if err := applyValuationFields(ctx, src, input.Daily, d, inst); err != nil {
			return input, err
		}
	}
	if screen && needsIndustryFlow(d) {
		if err := applyIndustryFields(ctx, src, input.Daily, inst); err != nil {
			return input, err
		}
	}
	if (usesChartVolume(version) || version == IntervalEngineVersion) && needsInterval(d) {
		whole := usesWholeChips(version) && needsWholeChips(d, true)
		branches, err := loadIntervalFieldsRounded(ctx, src, input.Daily, chipDays(rows), inst, whole)
		if err != nil {
			return input, err
		}
		algorithm := analysis.BrokerIntervalVersion
		if whole {
			algorithm = analysis.BrokerIntervalLotVersion
		}
		input.Sources = append(input.Sources, map[string]any{"dataset": "broker_interval", "algorithm": algorithm, "days": branches})
	}
	datasets := []string{"TaiwanStockPER", "TaiwanStockMarketValue", "TaiwanStockMarginPurchaseShortSale", "TaiwanStockShareholding", "TaiwanStockHoldingSharesPer", "TaiwanStockSecuritiesLending", "TaiwanStockGovernmentBankBuySell", "TaiwanStockDividend", "TaiwanStockDividendResult", "TaiwanStockSplitPrice", "TaiwanStockCapitalReductionReferencePrice", "TaiwanStockPriceLimit", "TaiwanStockDayTrading", "TaiwanStockDayTradingSuspension", "TaiwanStockDispositionSecuritiesPeriod", "TaiwanStockMonthRevenue", "TaiwanStockFinancialStatements", "TaiwanStockBalanceSheet", "TaiwanStockCashFlowsStatement"}
	if screen {
		datasets = ScreenDatasets(d)
	}
	ds, e := src.datasetRecords(ctx, inst.Symbol, end, datasets)
	if e != nil {
		return input, e
	}
	input.Sources = append(input.Sources, ds...)
	if !screen && inst.Kind == "etf" {
		taxes, err := s.JSON(ctx, `SELECT to_jsonb(t) FROM research_tax_classifications t WHERE symbol=$1 AND from_date<=$2::date AND to_date>=$3::date ORDER BY from_date`, inst.Symbol, end, warm)
		if err != nil {
			return input, err
		}
		input.Sources = append(input.Sources, taxes...)
		for i := range input.Daily {
			for _, tax := range taxes {
				if text(tax["from_date"]) <= input.Daily[i].Date && text(tax["to_date"]) >= input.Daily[i].Date {
					input.Daily[i].Values["tax_classification"] = tax["classification"]
				}
			}
		}
	}
	byDate := map[string][]map[string]any{}
	for _, r := range ds {
		byDate[text(r["date"])] = append(byDate[text(r["date"])], r)
	}
	for i := range input.Daily {
		b := &input.Daily[i]
		for _, r := range byDate[b.Date] {
			p, _ := r["payload"].(map[string]any)
			applyDataset(b, text(r["dataset"]), p)
		}
	}
	if corporateTerms(version) {
		if err := applyOfficialChips(ctx, src, input.Daily, byDate, d, inst, screen); err != nil {
			return input, err
		}
	}
	if screen && (usesChartVolume(version) || version == IntervalEngineVersion || version == HolderEngineVersion) {
		for key := range NeededFields(d) {
			if holderField(key) {
				applyHolderFields(input.Daily, src.holderWeeks(ds))
				break
			}
		}
	}
	for _, r := range ds {
		extractEvents(&input, text(r["dataset"]), r["payload"].(map[string]any))
	}
	if !screen && corporateTerms(version) {
		closedDayLimits(input.Daily, ds)
		parValues(input.Events)
		suspendedDividends(input.Events, input.Daily)
	}
	events, e := src.instrumentEvents(ctx, inst.Symbol)
	if e != nil {
		return input, e
	}
	for i := range input.Daily {
		b := &input.Daily[i]
		for _, ev := range events {
			if text(ev["kind"]) == "suspension" && text(ev["start_date"]) <= b.Date && (ev["resume_date"] == nil || b.Date < text(ev["resume_date"])) {
				b.Values["suspended"] = true
			}
		}
	}
	if filingDeadlines(version) {
		if needsPublications(d) {
			if e = applyFilings(ctx, src, &input, want, !screen && corporateTerms(version) && d.Type != "intraday"); e != nil {
				return input, e
			}
		}
	} else if !screen || needsPublications(d) {
		if e = applyPublications(ctx, src, &input); e != nil {
			return input, e
		}
	}
	if marketIndex(version) {
		if e = applyMarketFields(ctx, src, input.Daily, d); e != nil {
			return input, e
		}
	}
	technicalFields(input.Daily, d, version, want)
	if !screen && corporateTerms(version) {
		markPauses(input.Daily, ds)
	}
	if d.Type == "intraday" {
		mins, e := s.JSON(ctx, `SELECT to_jsonb(m) FROM official_minutes m WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date AND session='regular' ORDER BY minute`, inst.Symbol, from.AddDate(0, 0, -90).Format("2006-01-02"), end)
		if e != nil {
			return input, e
		}
		for _, r := range mins {
			date := text(r["date"])
			t, e := time.Parse(time.RFC3339, text(r["minute"]))
			if e != nil {
				return input, e
			}
			key := t.In(time.FixedZone("Asia/Taipei", 8*3600)).Format("2006-01-02T15:04")
			m := Bar{Key: key, Date: date, Symbol: inst.Symbol, Kind: inst.Kind, Market: inst.Market, Open: number(r["open"]), High: number(r["high"]), Low: number(r["low"]), Close: number(r["close"]), Volume: number(r["volume"]), VolumeMissing: r["volume"] == nil, Revision: int64(number(r["revision"])), Values: map[string]any{}}
			// Day-derived values must be from a completed prior day. Eligibility/limits are published pre-market.
			j := sort.Search(len(input.Daily), func(i int) bool { return input.Daily[i].Date >= date })
			if j > 0 {
				for k, v := range input.Daily[j-1].Values {
					m.Values[k] = v
				}
				m.Market = input.Daily[j-1].Market
				m.FieldInfo = input.Daily[j-1].FieldInfo
			}
			if j < len(input.Daily) && input.Daily[j].Date == date {
				for _, k := range []string{"limit_up", "limit_down", "daytrade_eligible", "tax_classification"} {
					m.Values[k] = input.Daily[j].Values[k]
				}
			}
			input.Minutes = append(input.Minutes, m)
		}
	}
	return input, nil
}
func text(v any) string {
	switch v := v.(type) {
	case nil:
		return ""
	case string:
		return v
	}
	return fmt.Sprint(v)
}
func number(v any) float64 { n, _ := num(v); return n }

// marginFields are read off a day's margin balances.
var marginFields = []string{"margin_balance", "margin_change", "short_balance", "short_change"}

// brokerField: a figure of the brokers' trading, 主力 or 區間主力.
func brokerField(id string) bool {
	return strings.HasPrefix(id, "broker_") || id == "m1" || id == "m5" || id == "m10" || id == "m20"
}

func readsBrokers(needed map[string]bool) bool {
	for id := range needed {
		if brokerField(id) {
			return true
		}
	}
	return false
}

// publishedValuations are the figures of the exchanges' daily list of 本益比.
var publishedValuations = []string{"per", "pbr", "dividend_yield"}

// applyOfficialChips sets the figures whose days without a row the exchanges'
// own records settle (user, 2026-12-30), as of research-v23.
//
//   - 融資融券: 0 for a stock neither exchange's list has (applyNoMargin).
//   - 借券成交股數: the shares of 證交所's lending trades, 0 without one.
//     FinMind counts lots, and drops trades that are alike.
//   - 八大行庫淨買賣超: the row of the eight together. Earlier versions add
//     the eight's own rows to it, which doubles the figure.
//   - 本益比, 股價淨值比, 殖利率: a day the exchange published none of the
//     stock is marked (unpublishedMark): its conditions do not hold (user,
//     2026-12-30).
//   - 主力: a day the source has none of the stock is marked
//     (brokerlessMark): its conditions do not hold either (user, 2026-12-30).
//     So is one without the 八大行庫 (banklessMark; user, 2026-12-31), which
//     are added up from the same branch reports.
//   - 市值: the close times the shares issued that day where the source has
//     left a day out, as it did nine times in five years.
func applyOfficialChips(ctx context.Context, src loadSource, bars []Bar, byDate map[string][]map[string]any, d Definition, inst Instrument, screen bool) error {
	if len(bars) == 0 {
		return nil
	}
	needed := NeededFields(d)
	if slices.ContainsFunc(marginFields, func(id string) bool { return needed[id] }) {
		if err := applyNoMargin(ctx, src, bars, inst); err != nil {
			return err
		}
	}
	if needed["lending"] {
		lots, err := src.lending(ctx, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date)
		if err != nil {
			return err
		}
		for i := range bars {
			b := &bars[i]
			delete(b.Values, "lending")
			if n, ok := lots[b.Date]; ok && !b.MissingPriceRow && (b.Market == "twse" || b.Market == "tpex") {
				b.Values["lending"] = n * 1000
			}
		}
	}
	// A screening's condition without a value does not hold as it is.
	var brokerless map[string]bool
	if !screen && (readsBrokers(needed) || needed["bank_net"]) {
		var err error
		if brokerless, err = src.brokerless(ctx, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date); err != nil {
			return err
		}
	}
	if readsBrokers(needed) {
		for i := range bars {
			if brokerless[bars[i].Date] && !bars[i].MissingPriceRow {
				bars[i].Values[brokerlessMark] = true
			}
		}
	}
	if slices.ContainsFunc(publishedValuations, func(id string) bool { return needed[id] }) {
		days, err := src.unpublished(ctx, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date)
		if err != nil {
			return err
		}
		for i := range bars {
			if days[bars[i].Date] && bars[i].Values["per"] == nil && bars[i].Values["pbr"] == nil && bars[i].Values["dividend_yield"] == nil {
				bars[i].Values[unpublishedMark] = true
			}
		}
	}
	if needed["market_value"] {
		for i := range bars {
			b := &bars[i]
			if shares, ok := num(b.Values["issued"]); ok && shares > 0 && b.Close > 0 && b.Values["market_value"] == nil && !b.MissingPriceRow && text(b.Values["shares_date"]) == b.Date {
				b.Values["market_value"] = b.Close * shares
			}
		}
	}
	if needed["bank_net"] {
		for i := range bars {
			b := &bars[i]
			delete(b.Values, "bank_net")
			if b.ConfirmedZero {
				b.Values["bank_net"] = 0.
			}
			for _, r := range byDate[b.Date] {
				p, _ := r["payload"].(map[string]any)
				if text(r["dataset"]) != "TaiwanStockGovernmentBankBuySell" || text(p["bank_name"]) != "八大官股" {
					continue
				}
				buy, ok := num(p["buy"])
				if sell, ok2 := num(p["sell"]); ok && ok2 {
					b.Values["bank_net"] = buy - sell
				}
			}
			if brokerless[b.Date] && b.Values["bank_net"] == nil && !b.MissingPriceRow {
				b.Values[banklessMark] = true
			}
		}
	}
	return nil
}

// applyNoMargin gives a stock that could not be traded on margin its balances
// of 0: on a day whose lists of both exchanges are known it is in neither, and
// the site has no balance of it (margin_days; user, 2026-12-30).
func applyNoMargin(ctx context.Context, src loadSource, bars []Bar, inst Instrument) error {
	if len(bars) == 0 {
		return nil
	}
	days, err := src.marginDays(ctx, inst.Symbol, bars[0].Date, bars[len(bars)-1].Date)
	if err != nil {
		return err
	}
	for i := range bars {
		b := &bars[i]
		if !days[b.Date] || b.MissingPriceRow || b.Market != "twse" && b.Market != "tpex" || b.Values["margin_balance"] != nil || b.Values["short_balance"] != nil {
			continue
		}
		for _, id := range marginFields {
			b.Values[id] = 0.
		}
	}
	return nil
}

func applyDataset(b *Bar, d string, p map[string]any) {
	m := b.Values
	copyValue := func(dst, src string, scale float64) {
		if n, ok := num(p[src]); ok {
			m[dst] = n * scale
		}
	}
	switch d {
	case "TaiwanStockPER":
		copyValue("per", "PER", 1)
		copyValue("pbr", "PBR", 1)
		copyValue("dividend_yield", "dividend_yield", .01)
	case "TaiwanStockMarketValue":
		copyValue("market_value", "market_value", 1)
	case "TaiwanStockShareholding":
		copyValue("foreign_holding", "ForeignInvestmentSharesRatio", .01)
	case "TaiwanStockMarginPurchaseShortSale":
		copyValue("margin_balance", "MarginPurchaseTodayBalance", 1)
		copyValue("short_balance", "ShortSaleTodayBalance", 1)
		for _, pair := range [][3]string{{"margin_change", "MarginPurchaseTodayBalance", "MarginPurchaseYesterdayBalance"}, {"short_change", "ShortSaleTodayBalance", "ShortSaleYesterdayBalance"}} {
			a, ok := num(p[pair[1]])
			c, ok2 := num(p[pair[2]])
			if ok && ok2 {
				m[pair[0]] = a - c
			}
		}
	case "TaiwanStockPriceLimit":
		copyValue("limit_up", "limit_up", 1)
		copyValue("limit_down", "limit_down", 1)
	case "TaiwanStockDayTrading":
		m["daytrade_eligible"] = true // presence in official target list, not trading volume
	case "TaiwanStockSecuritiesLending":
		if v, ok := num(p["volume"]); ok {
			m["lending"] = number(m["lending"]) + v
		}
	case "TaiwanStockGovernmentBankBuySell":
		buy, ok := num(p["buy"])
		sell, ok2 := num(p["sell"])
		if ok && ok2 {
			m["bank_net"] = number(m["bank_net"]) + buy - sell
		}
	}
}
func extractEvents(input *Input, d string, p map[string]any) {
	switch d {
	case "TaiwanStockDividend":
		date := text(p["CashExDividendTradingDate"])
		cash := number(p["CashEarningsDistribution"]) + number(p["CashStatutorySurplus"])
		if len(date) == 10 && cash > 0 {
			ev := Event{Date: date, Kind: "dividend", Cash: cash, PayDate: text(p["CashDividendPaymentDate"]), Evidence: p}
			if len(ev.PayDate) != 10 {
				ev.Block = "現金股利缺發放日期"
			}
			input.Events = append(input.Events, ev)
		}
		date = text(p["StockExDividendTradingDate"])
		if len(date) == 10 && (number(p["StockEarningsDistribution"])+number(p["StockStatutorySurplus"])) > 0 {
			input.Events = append(input.Events, Event{Date: date, Kind: "stock_dividend", Evidence: p, Block: "配股缺完整比例、交付與零股處理證據"})
		}
	case "TaiwanStockSplitPrice":
		input.Events = append(input.Events, Event{Date: text(p["date"]), Kind: "split", Evidence: p, Block: "分割缺正式換股比例，禁止用已四捨五入的參考價格比推算"})
	case "TaiwanStockCapitalReductionReferencePrice":
		input.Events = append(input.Events, Event{Date: text(p["date"]), Kind: "capital_reduction", Evidence: p, Block: "減資缺有效股數比例／退還資金證據，禁止以價格比猜測"})
	}
}

// parValues gives each stock dividend and capital reduction the par value of
// its day: 10, divided at every change of par value before it.
func parValues(events []Event) {
	for i := range events {
		e := &events[i]
		if e.Kind != "stock_dividend" && e.Kind != "capital_reduction" {
			continue
		}
		par := parValue
		for _, change := range events {
			ev, _ := change.Evidence.(map[string]any)
			if change.Kind != "split" || change.Date >= e.Date || text(ev["type"]) != "面額變更" {
				continue
			}
			if n, d := shareaction.SplitRatio(number(ev["before_price"]), number(ev["after_price"])); n > 0 {
				par *= float64(d) / float64(n)
			}
		}
		if par != parValue {
			e.Par = par
		}
	}
}

// closedDayLimits corrects the price limits of the first trading day after an
// ex-dividend or ex-rights day on which the market was closed. The provider's
// TPEx limits of such a day are those of the close before, as if nothing had
// gone ex (12 stocks on 2024-07-26 and 2024-10-04, after typhoons); the
// exchange's own result of the ex-day has the right ones.
func closedDayLimits(bars []Bar, records []map[string]any) {
	for _, r := range records {
		if text(r["dataset"]) != "TaiwanStockDividendResult" {
			continue
		}
		p, _ := r["payload"].(map[string]any)
		date, up, down := text(r["date"]), number(p["max_price"]), number(p["min_price"])
		i := sort.Search(len(bars), func(i int) bool { return bars[i].Date >= date })
		if i == 0 || i == len(bars) || bars[i].Date == date || up <= 0 || down <= 0 || number(bars[i].Values["limit_up"]) <= 0 {
			continue
		}
		if previous := lastClose(bars, i); previous > 0 && math.Abs(previous-number(p["before_price"])) < .005 {
			bars[i].Values["limit_up"], bars[i].Values["limit_down"] = up, down
		}
	}
}

// markPauses marks the days without a price that are no gap in the data,
// besides the suspensions and days of odd lots a backtest knows: those before
// a stock's first price, those on the emerging market before its listing,
// those before a reduction or a split, for which the exchange stops its
// trading, and those whose row says that nothing traded.
// The site's record of suspensions begins later than its prices, so a
// condition that read back over such a day in 2021 stopped a backtest.
func markPauses(bars []Bar, records []map[string]any) {
	mark := func(i int, suspended bool) {
		if bars[i].Values == nil {
			bars[i].Values = map[string]any{}
		}
		bars[i].Values[pausedMark] = true
		if suspended {
			bars[i].Values["suspended"] = true
		}
	}
	for i := 0; i < len(bars) && bars[i].MissingPriceRow; i++ {
		mark(i, false)
	}
	for _, r := range records {
		if name := text(r["dataset"]); name != "TaiwanStockCapitalReductionReferencePrice" && name != "TaiwanStockSplitPrice" {
			continue
		}
		date := text(r["date"])
		for i := sort.Search(len(bars), func(i int) bool { return bars[i].Date >= date }) - 1; i >= 0 && bars[i].MissingPriceRow; i-- {
			mark(i, true)
		}
	}
	for i := range bars {
		if bars[i].Gap && !bars[i].MissingPriceRow && !untraded(bars[i]) || bars[i].Market == "emerging" {
			mark(i, false)
		}
	}
}

// lastClose is the last price before bar i, 0 without one.
func lastClose(bars []Bar, i int) float64 {
	for i--; i >= 0; i-- {
		if bars[i].Close > 0 {
			return bars[i].Close
		}
	}
	return 0
}

// suspendedDividends gives a capital reduction the cash dividends that went ex
// while the stock's trading was suspended for it: its reference price is
// without them too.
func suspendedDividends(events []Event, bars []Bar) {
	for i := range events {
		e := &events[i]
		if e.Kind != "capital_reduction" {
			continue
		}
		last := ""
		for j := sort.Search(len(bars), func(j int) bool { return bars[j].Date >= e.Date }) - 1; j >= 0; j-- {
			if bars[j].Close > 0 {
				last = bars[j].Date
				break
			}
		}
		for _, paid := range events {
			if last != "" && paid.Kind == "dividend" && paid.Date > last && paid.Date <= e.Date {
				e.Cash += paid.Cash
			}
		}
	}
}

func validDate(s string) bool {
	t, e := time.Parse("2006-01-02", s)
	return e == nil && t.Format("2006-01-02") == s
}
func CleanSymbol(s string) string { return strings.TrimSpace(s) }

func loadCoreRows(ctx context.Context, s *store.Store, inst Instrument, start, end string) ([]map[string]any, error) {
	return dbSource{s}.coreRows(ctx, inst, start, end)
}
