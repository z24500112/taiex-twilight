package research

import (
	"context"
	"fmt"
	"strings"
	"time"
	"twstock/internal/store"
)

type Missing struct {
	Symbol       string `json:"symbol"`
	Dataset      string `json:"dataset"`
	Start        string `json:"start"`
	End          string `json:"end"`
	Count        int    `json:"count"`
	Reason       string `json:"reason"`
	Downloadable bool   `json:"downloadable"`
}
type Preflight struct {
	Ready             bool      `json:"ready"`
	Symbols           int       `json:"symbols"`
	PriceRows         int       `json:"price_rows"`
	MinuteDays        int       `json:"minute_days"`
	EstimatedRequests int       `json:"estimated_requests"`
	Missing           []Missing `json:"missing"`
	Warnings          []string  `json:"warnings"`
	Engine            string    `json:"engine_version"`
	// Suspensions are the trading suspensions of the backtest's stocks in its
	// range, or close enough before it to reach its first days' conditions.
	Suspensions []map[string]any `json:"suspensions"`
	// Untraded are the stocks with days of no regular-session trades (odd
	// lots only) in the range or the 60 days before it: how many, when.
	Untraded []map[string]any `json:"untraded"`
	// Listings are the stocks listed within the range with no prices before
	// their listing: their first bars cannot fill the conditions' reach.
	Listings []map[string]any `json:"listings"`
}

var FieldDataset = map[string]string{
	"per": "TaiwanStockPER", "pbr": "TaiwanStockPER", "dividend_yield": "TaiwanStockPER", "market_value": "TaiwanStockMarketValue",
	"margin_balance": "TaiwanStockMarginPurchaseShortSale", "margin_change": "TaiwanStockMarginPurchaseShortSale", "short_balance": "TaiwanStockMarginPurchaseShortSale", "short_change": "TaiwanStockMarginPurchaseShortSale",
	"foreign_holding": "TaiwanStockShareholding", "large_holder": "TaiwanStockHoldingSharesPer", "lending": "TaiwanStockSecuritiesLending", "bank_net": "TaiwanStockGovernmentBankBuySell",
	"revenue": "TaiwanStockMonthRevenue", "revenue_mom": "TaiwanStockMonthRevenue", "revenue_yoy": "TaiwanStockMonthRevenue", "eps": "TaiwanStockFinancialStatements", "gross_margin": "TaiwanStockFinancialStatements", "operating_margin": "TaiwanStockFinancialStatements", "net_margin": "TaiwanStockFinancialStatements", "roe": "TaiwanStockFinancialStatements", "roa": "TaiwanStockFinancialStatements", "debt_ratio": "TaiwanStockBalanceSheet", "operating_cashflow": "TaiwanStockCashFlowsStatement",
	"disposition": "TaiwanStockDispositionSecuritiesPeriod", "ex_dividend": "TaiwanStockDividend", "daytrade_eligible": "TaiwanStockDayTrading",
}

func CheckRange(start, end string) error {
	if !validDate(start) || !validDate(end) || start > end {
		return fmt.Errorf("回測日期區間不正確")
	}
	a, _ := time.Parse("2006-01-02", start)
	b, _ := time.Parse("2006-01-02", end)
	if b.Sub(a).Hours()/24 > 3653 {
		return fmt.Errorf("單次回測最多10年")
	}
	if end >= store.TaipeiNow().Format("2006-01-02") && store.TaipeiNow().Hour() < 22 {
		return fmt.Errorf("請選已完成正式資料更新的日期")
	}
	if end > store.TaipeiNow().Format("2006-01-02") {
		return fmt.Errorf("不得回測未來日期")
	}
	return nil
}
func Inspect(ctx context.Context, s *store.Store, d Definition, start, end string) (Preflight, error) {
	return InspectVersion(ctx, s, d, start, end, EngineVersion)
}
func InspectVersion(ctx context.Context, s *store.Store, d Definition, start, end, version string) (Preflight, error) {
	out := Preflight{Ready: true, Missing: []Missing{}, Warnings: []string{"歷史內容依保存修訂重建；公告時間證據與內容版本分開記錄", "日線／分鐘模擬成交不保證實際委託排隊成交"}, Engine: version}
	if e := d.Validate(); e != nil {
		return out, e
	}
	if e := CheckRange(start, end); e != nil {
		return out, e
	}
	inst, e := Universe(ctx, s, d, start, end)
	if e != nil {
		return out, e
	}
	out.Symbols = len(inst)
	if e = listSuspensions(ctx, s, &out, inst, start, end, version); e != nil {
		return out, e
	}
	if e = listUntraded(ctx, s, &out, inst, start, end, version); e != nil {
		return out, e
	}
	if e = listListings(ctx, s, &out, inst, start, end, version); e != nil {
		return out, e
	}
	if len(inst) == 0 {
		out.Ready = false
		out.Missing = append(out.Missing, Missing{Reason: "範圍內沒有正式行情，請先於資料中心補抓"})
		return out, nil
	}
	symbols := []string{}
	for _, in := range inst {
		symbols = append(symbols, in.Symbol)
		if in.Kind == "etf" {
			var known bool
			if err := s.DB.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM prices p WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date AND NOT EXISTS(SELECT 1 FROM research_tax_classifications t WHERE t.symbol=p.symbol AND p.date BETWEEN t.from_date AND t.to_date))`, in.Symbol, start, end).Scan(&known); err != nil {
				return out, err
			}
			if !known || start < "2017-01-01" || end > "2026-12-31" {
				out.Missing = append(out.Missing, Missing{Symbol: in.Symbol, Reason: "ETF 缺已驗證生效期間的稅別／費率證據；不能猜測債券ETF免稅資格"})
			}
		}
	}
	for _, symbol := range d.Symbols {
		found := false
		for _, in := range inst {
			if in.Symbol == symbol {
				found = true
				break
			}
		}
		if !found {
			out.Missing = append(out.Missing, Missing{Symbol: symbol, Reason: "指定股票在此期間缺正式行情或不符合市場／標的資格，不能自動略過"})
		}
	}
	// Corporate actions must have been queried for the whole requested interval,
	// including successful empty responses, before a price-only run is accepted.
	for _, ds := range []string{"TaiwanStockDividend", "TaiwanStockSplitPrice", "TaiwanStockCapitalReductionReferencePrice"} {
		// A split or capital reduction query may cover the whole market (symbol
		// ''). Each kind of coverage is its own NOT EXISTS on the stock or the
		// market: an OR of the two, under a generic plan, made each day of the
		// prices scan the coverage index across every stock.
		covered := func(symbol string) string {
			return `NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=` + symbol + ` AND c.dataset=$4 AND c.start_date<=p.date AND c.end_date>=p.date AND c.status IN ('fetched','no_data'))`
		}
		uncovered := covered("i.symbol")
		if ds != "TaiwanStockDividend" {
			uncovered += " AND " + covered("''")
		}
		rows, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',i.symbol,'start',min(p.date),'end',max(p.date),'count',count(*)) FROM instruments i JOIN prices p ON p.symbol=i.symbol WHERE i.symbol=ANY($1) AND p.date BETWEEN $2::date AND $3::date AND `+uncovered+` GROUP BY i.symbol`, symbols, start, end, ds)
		if err != nil {
			return out, err
		}
		for _, row := range rows {
			out.Missing = append(out.Missing, Missing{text(row["symbol"]), ds, text(row["start"]), text(row["end"]), int(number(row["count"])), "尚未完成企業事件區間查詢，不能假設沒有股利或換股事件", true})
			out.EstimatedRequests++
		}
	}
	needed := NeededFields(d)
	datasets := map[string]bool{"TaiwanStockPriceLimit": true}
	for f := range needed {
		if ds := FieldDataset[f]; ds != "" {
			datasets[ds] = true
		}
		field, _ := FieldByID(f)
		if field.Frequency == "published" {
			var count int
			e = s.DB.QueryRow(ctx, `SELECT count(*) FROM dataset_records WHERE dataset=$1 AND symbol=ANY($2) AND date<=$3::date`, FieldDataset[f], symbols, end).Scan(&count)
			if e != nil {
				return out, e
			}
			if count == 0 {
				out.Missing = append(out.Missing, Missing{Dataset: FieldDataset[f], Reason: field.Name + "沒有財報或營收資料，無法回測"})
			}
		}
		if f == "industry" {
			out.Missing = append(out.Missing, Missing{Reason: "產業條件缺歷史有效期間證據，不使用目前分類回填"})
		}
	}
	if d.Type == "intraday" {
		datasets["TaiwanStockDayTrading"] = true
	}
	e = s.DB.QueryRow(ctx, `SELECT count(*) FROM prices WHERE symbol=ANY($1) AND date BETWEEN $2::date AND $3::date`, symbols, start, end).Scan(&out.PriceRows)
	if e != nil {
		return out, e
	}
	for dataset := range datasets {
		fieldPublished := false
		for _, f := range Fields {
			if FieldDataset[f.ID] == dataset && f.Frequency == "published" {
				fieldPublished = true
			}
		}
		if fieldPublished {
			continue
		}
		// A daily backtest does not trade a stock on a day outside its markets,
		// and so never reads that day's price limits. On the emerging market a
		// stock is not traded by any strategy and has none of these figures:
		// they are not asked for.
		var markets []string
		if dataset == "TaiwanStockPriceLimit" && d.Type != "intraday" {
			markets = d.Markets
		}
		// A stock the exchanges' lists leave out has no margin trading: its
		// balances are 0 (applyNoMargin).
		// 借券成交 is read off lending_days alone (applyOfficialChips).
		none, record := "", "AND NOT EXISTS(SELECT 1 FROM dataset_records r WHERE r.symbol=p.symbol AND r.dataset=$4 AND r.date=p.date)"
		if corporateTerms(version) {
			switch dataset {
			case "TaiwanStockMarginPurchaseShortSale":
				none = " AND NOT EXISTS(SELECT 1 FROM margin_days m WHERE m.date=p.date AND NOT p.symbol=ANY(m.gaps))"
			case "TaiwanStockSecuritiesLending":
				record = "AND $4<>'' AND NOT EXISTS(SELECT 1 FROM lending_days m WHERE m.date=p.date)"
			case "TaiwanStockGovernmentBankBuySell":
				// The source has no branch report for most days of odd lots
				// alone. The stock is not traded on them, and not entered
				// while a condition reads back over one (listUntraded).
				none = " AND p.close>0"
				// A condition on a day the source has none of does not hold and
				// the stock is not entered, on a daily backtest.
				if d.Type != "intraday" {
					none += " AND NOT EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=p.symbol AND c.start_date=p.date AND " + brokerlessDay + ")"
					if err := warnBrokerless(ctx, s, &out, symbols, start, end, "八大行庫", bankRow); err != nil {
						return out, err
					}
				}
			case "TaiwanStockPER":
				// A condition on what the exchange did not publish does not
				// hold and the stock is not entered, on a daily backtest.
				if d.Type != "intraday" {
					none = " AND NOT EXISTS(SELECT 1 FROM valuation_unpublished u WHERE u.symbol=p.symbol AND u.date=p.date)"
					if err := warnUnpublished(ctx, s, &out, symbols, start, end); err != nil {
						return out, err
					}
				}
			case "TaiwanStockMarketValue":
				// Worked out from the day's shares (applyOfficialChips).
				none = " AND p.close>0 AND NOT EXISTS(SELECT 1 FROM shares s WHERE s.symbol=p.symbol AND s.date=p.date AND s.issued>0)"
			}
		}
		rows, e := s.JSON(ctx, `SELECT jsonb_build_object('symbol',p.symbol,'start',min(p.date),'end',max(p.date),'count',count(*)) FROM prices p WHERE p.symbol=ANY($1) AND p.date BETWEEN $2::date AND $3::date AND p.volume>0 AND p.market<>'emerging' AND ($5::text[] IS NULL OR p.market=ANY($5)) `+record+none+` GROUP BY p.symbol`, symbols, start, end, dataset, markets)
		if e != nil {
			return out, e
		}
		for _, r := range rows {
			n := int(number(r["count"]))
			out.EstimatedRequests += n
			out.Missing = append(out.Missing, Missing{text(r["symbol"]), dataset, text(r["start"]), text(r["end"]), n, "必要資料尚未下載或來源無資料", true})
		}
	}
	if d.Type == "intraday" {
		rows, e := s.JSON(ctx, `WITH candidates AS(SELECT p.symbol,p.date,row_number() OVER(PARTITION BY p.date ORDER BY prev.amount DESC NULLS LAST,p.symbol)rn FROM prices p LEFT JOIN LATERAL(SELECT amount FROM prices WHERE symbol=p.symbol AND date<p.date ORDER BY date DESC LIMIT 1)prev ON true WHERE p.symbol=ANY($1) AND p.date BETWEEN $2::date AND $3::date AND p.volume>0)
 SELECT jsonb_build_object('symbol',c.symbol,'start',min(c.date),'end',max(c.date),'count',count(*)) FROM candidates c WHERE rn<=$4 AND NOT EXISTS(SELECT 1 FROM official_minute_days m WHERE m.symbol=c.symbol AND m.date=c.date AND row_count>0) GROUP BY c.symbol`, symbols, start, end, d.PoolSize)
		if e != nil {
			return out, e
		}
		for _, r := range rows {
			n := int(number(r["count"]))
			out.EstimatedRequests += n
			out.Missing = append(out.Missing, Missing{text(r["symbol"]), "TaiwanStockKBar", text(r["start"]), text(r["end"]), n, "股票池缺官方分鐘資料", true})
		}
		s.DB.QueryRow(ctx, `SELECT count(*) FROM official_minute_days WHERE symbol=ANY($1) AND date BETWEEN $2::date AND $3::date AND row_count>0`, symbols, start, end).Scan(&out.MinuteDays)
	}
	if intradayConditions(version) && d.Type != "intraday" && intradayOfStrategy(d.ConditionSets()) != nil {
		missing, minuteDays, earliest, err := inspectIntradayMinutes(ctx, s, symbols, start, end)
		if err != nil {
			return out, err
		}
		out.MinuteDays = minuteDays
		out.Missing = append(out.Missing, missing...)
		if earliest == "" || start < earliest {
			from := earliest
			if from == "" {
				from = "（尚無）"
			}
			out.Warnings = append(out.Warnings, "盤中價條件需要每檔每天的官方 1 分鐘 K；這些股票最早自 "+from+" 起才有，起日早於此的日期會列為缺漏")
		}
	}
	if corporateTerms(version) && d.Type != "intraday" && readsBrokers(needed) {
		if err := warnBrokerless(ctx, s, &out, symbols, start, end, "主力", brokerRow); err != nil {
			return out, err
		}
	}
	if corporateTerms(version) && d.Type != "intraday" {
		if err := warnNoGrowth(ctx, s, &out, symbols, needed, start, end); err != nil {
			return out, err
		}
	}
	if version != LegacyEngineVersion {
		missing, err := inspectChipFields(ctx, s, d, inst, start, end, version)
		if err != nil {
			return out, err
		}
		out.Missing = append(out.Missing, missing...)
	}
	missing, err := inspectMarketFields(ctx, s, d, start, end, version)
	if err != nil {
		return out, err
	}
	out.Missing = append(out.Missing, missing...)
	out.Ready = len(out.Missing) == 0
	return out, nil
}

// listSuspensions records the stocks' suspensions in the range, and those
// that ended within 60 days before it, and warns what the backtest does on
// those days. Two sources may record one suspension: it is listed once.
func listSuspensions(ctx context.Context, s *store.Store, out *Preflight, inst []Instrument, start, end, version string) error {
	symbols := make([]string, len(inst))
	for i, in := range inst {
		symbols[i] = in.Symbol
	}
	rows, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',e.symbol,'name',i.name,'start',e.start_date,'resume',e.resume_date,'reason',e.reason)
		FROM (SELECT DISTINCT ON (symbol,start_date) symbol,start_date,resume_date,reason FROM instrument_events
			WHERE kind='suspension' AND symbol=ANY($1) AND start_date<=$3::date AND (resume_date IS NULL OR resume_date>$2::date-60)
			ORDER BY symbol,start_date,resume_date DESC NULLS FIRST) e
		JOIN instruments i ON i.symbol=e.symbol ORDER BY e.start_date,e.symbol`, symbols, start, end)
	if err != nil {
		return err
	}
	out.Suspensions = rows
	if len(rows) == 0 {
		return nil
	}
	listed := []string{}
	for _, r := range rows {
		if len(listed) == 10 {
			listed = append(listed, fmt.Sprintf("等共 %d 筆", len(rows)))
			break
		}
		until := "尚未復牌"
		if r["resume"] != nil {
			until = text(r["resume"]) + " 復牌"
		}
		listed = append(listed, fmt.Sprintf("%s %s %s 起停止買賣、%s（%s）", text(r["symbol"]), text(r["name"]), text(r["start"]), until, text(r["reason"])))
	}
	rule := "停牌期間與復牌後計算範圍不足的日子不進場；持有中的股票在這些日子只依停損、停利與持有天數出場"
	if !suspensionWindows(version) {
		rule = "這些股票復牌後計算範圍不足時，回測會停止並標示不完整"
	}
	out.Warnings = append(out.Warnings, fmt.Sprintf("區間內有停牌：%s。%s。", strings.Join(listed, "；"), rule))
	return nil
}

// listUntraded records the stocks' days without regular-session trades: a
// price row whose prices are 0 while odd lots traded. research-v10 treats
// them as suspended days; before it they stop the backtest.
func listUntraded(ctx context.Context, s *store.Store, out *Preflight, inst []Instrument, start, end, version string) error {
	symbols := make([]string, len(inst))
	for i, in := range inst {
		symbols[i] = in.Symbol
	}
	rows, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',p.symbol,'name',i.name,'days',count(*),'from',min(p.date),'to',max(p.date))
		FROM prices p JOIN instruments i ON i.symbol=p.symbol
		WHERE p.symbol=ANY($1) AND p.date BETWEEN $2::date-60 AND $3::date AND p.close<=0 AND p.volume>0
		GROUP BY p.symbol,i.name ORDER BY count(*) DESC,p.symbol`, symbols, start, end)
	if err != nil {
		return err
	}
	out.Untraded = rows
	if len(rows) == 0 {
		return nil
	}
	days := 0
	listed := []string{}
	for _, r := range rows {
		days += int(number(r["days"]))
		if len(listed) < 10 {
			listed = append(listed, fmt.Sprintf("%s %s %d 天", text(r["symbol"]), text(r["name"]), int(number(r["days"]))))
		}
	}
	if len(rows) > 10 {
		listed = append(listed, "等")
	}
	rule := "這些日子不交易；計算範圍因此不足的日子不進場，持有中的股票只依停損、停利與持有天數出場"
	if !untradedDays(version) {
		rule = "這些日子會讓回測停止並標示不完整"
	}
	out.Warnings = append(out.Warnings, fmt.Sprintf("區間內有 %d 檔股票共 %d 天一般交易時段無成交（只有零股成交）：%s。%s。", len(rows), days, strings.Join(listed, "、"), rule))
	return nil
}

// warnUnpublished names the stocks the exchange published no 本益比, 股價淨值比
// and 殖利率 of on days of the range.
func warnUnpublished(ctx context.Context, s *store.Store, out *Preflight, symbols []string, start, end string) error {
	rows, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',u.symbol,'name',i.name,'days',count(*)) FROM valuation_unpublished u JOIN instruments i ON i.symbol=u.symbol
 WHERE u.symbol=ANY($1) AND u.date BETWEEN $2::date AND $3::date GROUP BY u.symbol,i.name ORDER BY u.symbol`, symbols, start, end)
	if err != nil || len(rows) == 0 {
		return err
	}
	listed := []string{}
	for _, r := range rows {
		listed = append(listed, fmt.Sprintf("%s %s %d 天", text(r["symbol"]), text(r["name"]), int(number(r["days"]))))
	}
	out.Warnings = append(out.Warnings, "區間內櫃買中心沒有公布本益比、股價淨值比與殖利率："+strings.Join(listed, "、")+"。這些日子用到這三項的條件不成立，不進場；持有中的股票只依停損、停利與持有天數出場。")
	return nil
}

// warnNoGrowth counts the stocks' months in the range whose growth of revenue
// cannot be worked out (noGrowth), of those they traded in.
func warnNoGrowth(ctx context.Context, s *store.Store, out *Preflight, symbols []string, needed map[string]bool, start, end string) error {
	for _, field := range []string{"revenue_yoy", "revenue_mom"} {
		if !needed[field] {
			continue
		}
		var months, stocks int
		if err := s.DB.QueryRow(ctx, `WITH m AS MATERIALIZED(SELECT DISTINCT ON(symbol,date) symbol,date,CASE WHEN jsonb_typeof(payload->'revenue')='number' THEN (payload->>'revenue')::float8 END v FROM dataset_records
 WHERE dataset='TaiwanStockMonthRevenue' AND symbol=ANY($1) AND date BETWEEN $2::date-interval '15 months' AND $3::date ORDER BY symbol,date,revision DESC)
 SELECT count(*),count(DISTINCT t.symbol) FROM m t LEFT JOIN m b ON b.symbol=t.symbol AND b.date=(t.date-make_interval(months=>$4))::date
 WHERE t.date>$2::date-interval '1 month' AND t.v IS NOT NULL AND (b.v<=0 OR b.v IS NULL AND EXISTS(SELECT 1 FROM revenue_months r WHERE r.month IN ((t.date-interval '1 month')::date,(t.date-make_interval(months=>$4+1))::date)))
 AND EXISTS(SELECT 1 FROM prices p WHERE p.symbol=t.symbol AND p.date BETWEEN greatest(t.date,$2::date) AND least((t.date+interval '1 month')::date,$3::date) AND p.market IN ('twse','tpex'))`, symbols, start, end, growthFields[field]).Scan(&months, &stocks); err != nil {
			return err
		}
		if months > 0 {
			f, _ := FieldByID(field)
			out.Warnings = append(out.Warnings, fmt.Sprintf("區間內有 %d 檔股票共 %d 個月算不出%s（比較月份的營收是 0、負數或官方沒有公布）。這些月份條件不成立，不進場；持有中的股票只依停損、停利與持有天數出場。", stocks, months, f.Name))
		}
	}
	return nil
}

// The rows a day has 主力 and 八大行庫 in.
const (
	brokerRow = `SELECT 1 FROM broker_daily b WHERE b.symbol=c.symbol AND b.date=c.start_date`
	bankRow   = `SELECT 1 FROM dataset_records b WHERE b.dataset='TaiwanStockGovernmentBankBuySell' AND b.symbol=c.symbol AND b.date=c.start_date`
)

// warnBrokerless counts the days the source has no branch report of the stocks
// and so no figure, 主力 or 八大行庫, whose rows are row.
func warnBrokerless(ctx context.Context, s *store.Store, out *Preflight, symbols []string, start, end, figure, row string) error {
	var days, stocks int
	if err := s.DB.QueryRow(ctx, `SELECT count(*),count(DISTINCT c.symbol) FROM coverage c JOIN prices p ON p.symbol=c.symbol AND p.date=c.start_date AND p.close>0 AND p.volume>0 AND p.market IN ('twse','tpex')
 WHERE c.symbol=ANY($1) AND `+brokerlessDay+` AND c.start_date BETWEEN $2::date AND $3::date AND NOT EXISTS(`+row+`)`, symbols, start, end).Scan(&days, &stocks); err != nil || days == 0 {
		return err
	}
	out.Warnings = append(out.Warnings, fmt.Sprintf("區間內有 %d 檔股票共 %d 天來源沒有%s資料。計算期間包含這些日子時，%s條件不成立，不進場；持有中的股票只依停損、停利與持有天數出場。", stocks, days, figure, figure))
	return nil
}

// listListings records the stocks listed within the range with no prices
// before their listing. A stock whose first prices are of the emerging
// market (its listing date there) has that history when it lists, and is
// not one. research-v12 does not enter them while their bars
// are fewer than the conditions read back; before it they stop the backtest.
func listListings(ctx context.Context, s *store.Store, out *Preflight, inst []Instrument, start, end, version string) error {
	symbols := make([]string, len(inst))
	for i, in := range inst {
		symbols[i] = in.Symbol
	}
	rows, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',i.symbol,'name',i.name,'listed',i.listed_on)
		FROM instruments i WHERE i.symbol=ANY($1) AND i.listed_on BETWEEN $2::date AND $3::date
		AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=i.symbol AND p.date<i.listed_on)
		AND (SELECT p.market FROM prices p WHERE p.symbol=i.symbol ORDER BY p.date LIMIT 1) IN ('twse','tpex')
		ORDER BY i.listed_on,i.symbol`, symbols, start, end)
	if err != nil {
		return err
	}
	out.Listings = rows
	if len(rows) == 0 {
		return nil
	}
	listed := []string{}
	for _, r := range rows {
		if len(listed) < 10 {
			listed = append(listed, fmt.Sprintf("%s %s %s", text(r["symbol"]), text(r["name"]), text(r["listed"])))
		}
	}
	if len(rows) > 10 {
		listed = append(listed, "等")
	}
	rule := "上市後的 K 棒不足條件所需的長度時不進場"
	if !newListings(version) {
		rule = "上市初期條件算不出來，回測會停止並標示不完整"
	}
	out.Warnings = append(out.Warnings, fmt.Sprintf("區間內有 %d 檔股票在期間內上市、上市前沒有行情：%s。%s。", len(rows), strings.Join(listed, "、"), rule))
	return nil
}

// inspectIntradayMinutes lists, for a strategy reading 盤中價 fields
// (research-v19), the traded stock-days of the range whose official minute
// K is absent (downloadable) or has quiet minutes the tape evidence has not
// certified yet (the evidence sweep checks them), with the count of complete
// days and the stocks' earliest minute day.
func inspectIntradayMinutes(ctx context.Context, s *store.Store, symbols []string, start, end string) ([]Missing, int, string, error) {
	rows, err := s.JSON(ctx, `WITH days AS (
 SELECT p.symbol,p.date,m.row_count,EXISTS(SELECT 1 FROM minute_evidence_checks e WHERE e.symbol=p.symbol AND e.date=p.date AND e.status IN ('verified','not_needed')) certified
 FROM prices p LEFT JOIN official_minute_days m ON m.symbol=p.symbol AND m.date=p.date
 WHERE p.symbol=ANY($1) AND p.date BETWEEN $2::date AND $3::date AND p.volume>0)
 SELECT jsonb_build_object('symbol',symbol,'absent',row_count IS NULL OR row_count=0,'start',min(date),'end',max(date),'count',count(*)) FROM days
 WHERE row_count IS NULL OR row_count=0 OR (NOT certified AND row_count<266) GROUP BY symbol,row_count IS NULL OR row_count=0 ORDER BY symbol`, symbols, start, end)
	if err != nil {
		return nil, 0, "", err
	}
	out := []Missing{}
	for _, r := range rows {
		n := int(number(r["count"]))
		if r["absent"] == true {
			out = append(out, Missing{text(r["symbol"]), "TaiwanStockKBar", text(r["start"]), text(r["end"]), n, "盤中價條件需要的官方分鐘 K 尚未下載", true})
		} else {
			out = append(out, Missing{text(r["symbol"]), "TaiwanStockKBar", text(r["start"]), text(r["end"]), n, "官方分鐘 K 的無成交分鐘尚未以逐筆成交核對；系統會自動核對", false})
		}
	}
	var complete int
	var earliest string
	if err = s.DB.QueryRow(ctx, `SELECT count(*) FILTER (WHERE date>=$2::date),coalesce(min(date)::text,'') FROM official_minute_days WHERE symbol=ANY($1) AND row_count>0 AND date<=$3::date`, symbols, start, end).Scan(&complete, &earliest); err != nil {
		return nil, 0, "", err
	}
	return out, complete, earliest, nil
}
