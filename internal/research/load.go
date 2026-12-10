package research

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
	"twstock/internal/analysis"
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
}
type Input struct {
	Engine     string           `json:"engine_version,omitempty"`
	Instrument Instrument       `json:"instrument"`
	Daily      []Bar            `json:"daily"`
	Minutes    []Bar            `json:"minutes,omitempty"`
	Events     []Event          `json:"events"`
	Sources    []map[string]any `json:"sources"`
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
	return load(ctx, s, d, inst, start, end, false, version)
}
func LoadScreenVersion(ctx context.Context, s *store.Store, d Definition, inst Instrument, date, version string) (Input, error) {
	return load(ctx, s, d, inst, date, date, true, version)
}
func load(ctx context.Context, s *store.Store, d Definition, inst Instrument, start, end string, screen bool, version string) (Input, error) {
	if !supportedEngine(version) {
		return Input{}, fmt.Errorf("不支援此工作記錄的計算版本")
	}
	input := Input{Engine: version, Instrument: inst, Daily: []Bar{}, Minutes: []Bar{}, Events: []Event{}, Sources: []map[string]any{}}
	from, _ := time.Parse("2006-01-02", start)
	warm := from.AddDate(0, 0, -2000).Format("2006-01-02")
	if screen {
		if version != EngineVersion {
			d.HornLookback = 0
		}
		if lookback := ScreenLookback(d); lookback > 0 {
			var finiteStart string
			eligible := "p.close>0"
			fields := NeededFields(d)
			if d.HornLookback > 0 && (fields["boll_bull_horn"] || fields["boll_bear_horn"]) {
				eligible += " AND NOT EXISTS (SELECT 1 FROM effective_broker_daily b WHERE b.symbol=p.symbol AND b.date=p.date AND b.confirmed_no_trades)"
			}
			err := s.DB.QueryRow(ctx, `SELECT coalesce((SELECT p.date::text FROM prices p WHERE p.symbol=$1 AND p.date<=$2::date AND `+eligible+` ORDER BY p.date DESC OFFSET $3 LIMIT 1),$4)`, inst.Symbol, end, lookback, warm).Scan(&finiteStart)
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
	rows, e := loadCoreRows(ctx, s, queryInstrument, warm, end)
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
	for source, dates := range sourceDates {
		input.Sources = append(input.Sources, map[string]any{"dataset": "正式日行情", "source": source, "dates": dates})
	}
	for i := range input.Daily {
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
					b.Values[fmt.Sprintf("m%d", n)] = ratio(total, vol)
				}
				if validVol && name == "trust" && n == 3 {
					b.Values["trust_volume3"] = ratio(total, vol)
				}
			}
		}
	}
	if version != LegacyEngineVersion {
		applyChipFields(input.Daily, chipDays(rows), inst)
	}
	if usesWholeChips(version) && needsWholeChips(d, false) {
		applyWholeInstitutionFields(input.Daily, chipDays(rows), inst)
		input.Sources = append(input.Sources, map[string]any{"dataset": "institution_daily_lots", "algorithm": analysis.InstitutionLotVersion, "days": chipDays(rows)})
	}
	if needsForeignTrust(d) {
		if err := applyForeignTrustFields(ctx, s, input.Daily, inst); err != nil {
			return input, err
		}
	}
	if (usesChartVolume(version) || version == IntervalEngineVersion) && needsInterval(d) {
		whole := usesWholeChips(version) && needsWholeChips(d, true)
		branches, err := loadIntervalFieldsRounded(ctx, s, input.Daily, chipDays(rows), inst, whole)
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
	ds, e := s.JSON(ctx, `SELECT jsonb_build_object('dataset',dataset,'date',date,'record_key',record_key,'revision',revision,'payload',payload) FROM dataset_records WHERE symbol=$1 AND date<=$2::date AND dataset=ANY($3) ORDER BY date,dataset,record_key`, inst.Symbol, end, datasets)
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
	if screen && (usesChartVolume(version) || version == IntervalEngineVersion || version == HolderEngineVersion) {
		for key := range NeededFields(d) {
			if holderField(key) {
				applyHolderFields(input.Daily, ds)
				break
			}
		}
	}
	for _, r := range ds {
		extractEvents(&input, text(r["dataset"]), r["payload"].(map[string]any))
	}
	events, e := s.JSON(ctx, `SELECT to_jsonb(e) FROM instrument_events e WHERE symbol=$1 ORDER BY start_date`, inst.Symbol)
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
	if !screen || needsPublications(d) {
		if e = applyPublications(ctx, s, &input); e != nil {
			return input, e
		}
	}
	TechnicalVersion(input.Daily, d, version)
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
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}
func number(v any) float64 { n, _ := num(v); return n }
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

func validDate(s string) bool {
	t, e := time.Parse("2006-01-02", s)
	return e == nil && t.Format("2006-01-02") == s
}
func CleanSymbol(s string) string { return strings.TrimSpace(s) }

func loadCoreRows(ctx context.Context, s *store.Store, inst Instrument, start, end string) ([]map[string]any, error) {
	return s.JSON(ctx, `WITH days AS(SELECT DISTINCT date FROM calendar WHERE is_open AND date BETWEEN $2::date AND $3::date UNION SELECT date FROM prices WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date)
 SELECT jsonb_build_object('date',c.date,'open',p.open,'high',p.high,'low',p.low,'close',p.close,'volume',p.volume,'amount',p.amount,'change',p.change,'market',COALESCE(p.market,mp.market,$4),'revision',GREATEST(p.revision,n.revision,b.revision,sh.revision),'source',p.source,'has_price',p.symbol IS NOT NULL,'institution_source',n.source,'broker_source',b.source,'shares_source',sh.source,
 'trust_net',n.trust_buy-n.trust_sell,'foreign_net',n.foreign_buy-n.foreign_sell,'dealer_net',n.dealer_buy-n.dealer_sell,'broker_net',b.top_buy-b.top_sell,'issued',sh.issued,'shares_date',sh.date,'confirmed_zero',COALESCE(b.confirmed_no_trades,false),
 'foreign_buy',n.foreign_buy,'foreign_sell',n.foreign_sell,'trust_buy',n.trust_buy,'trust_sell',n.trust_sell)
 FROM days c LEFT JOIN prices p ON p.symbol=$1 AND p.date=c.date LEFT JOIN institutional n ON n.symbol=$1 AND n.date=c.date
 LEFT JOIN effective_broker_daily b ON b.symbol=$1 AND b.date=c.date
 LEFT JOIN LATERAL(SELECT issued,date,revision,source FROM shares WHERE symbol=$1 AND date<=c.date ORDER BY date DESC LIMIT 1)sh ON true
 LEFT JOIN LATERAL(SELECT market FROM market_periods WHERE symbol=$1 AND from_date<=c.date AND (to_date IS NULL OR to_date>=c.date) ORDER BY from_date DESC LIMIT 1)mp ON true
 WHERE ($5='' OR c.date>=NULLIF($5,'')::date) AND ($6='' OR c.date<=NULLIF($6,'')::date) ORDER BY c.date`, inst.Symbol, start, end, inst.Market, inst.Listed, inst.Delisted)
}
