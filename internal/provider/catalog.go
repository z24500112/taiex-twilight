package provider

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
)

// Dataset is the reviewed whitelist. The original units are retained in payloads;
// only canonical price/volume models convert to shares and TWD.
type Dataset struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Group      string   `json:"group"`
	Tier       string   `json:"tier"`
	Frequency  string   `json:"frequency"`
	Endpoint   string   `json:"endpoint"`
	Keys       []string `json:"keys"`
	Units      string   `json:"units"`
	Note       string   `json:"note"`
	Since      string   `json:"since,omitempty"`
	OnDemand   bool     `json:"on_demand"`
	Global     bool     `json:"global"`
	MarketWide bool     `json:"market_wide"`
	Batch      bool     `json:"batch"`
	StockOnly  bool     `json:"stock_only"`
	ETFOnly    bool     `json:"etf_only"`
	Columns    string   `json:"columns"`
	// DataIDs lists the data_id values a global dataset is requested by.
	DataIDs        []string `json:"data_ids,omitempty"`
	UpdateSchedule string   `json:"update_schedule"`
	// AheadDays reaches past the release date: a record dated by a future
	// event (a dividend's record date) is published when it is announced, so
	// the nightly update also asks for the days ahead.
	AheadDays int    `json:"ahead_days,omitempty"`
	Core      string `json:"core,omitempty"`
	Display   any    `json:"display"`
}

var Catalog = []Dataset{
	{ID: "TaiwanStockInfo", Name: "標的市場資訊", Group: "股利與事件", Frequency: "master", Global: true, Units: "來源市場、產業及日期"},
	{ID: "TaiwanStockDelisting", Name: "下市櫃紀錄", Group: "股利與事件", Frequency: "master", Global: true, Units: "日期、股票代號"},
	{ID: "TaiwanStockTotalReturnIndex", Name: "加權／櫃買報酬指數", Group: "大盤資料", Global: true, MarketWide: true, DataIDs: []string{"TAIEX", "TPEx"}, Units: "price：指數點", Note: "大盤整體數據，非此個股；TAIEX 與 TPEx 分別保存"},
	{ID: "TaiwanExchangeRate", Name: "臺灣銀行牌告匯率", Group: "大盤資料", Global: true, MarketWide: true,
		DataIDs: []string{"USD", "JPY", "EUR", "CNY", "HKD", "GBP", "AUD", "CAD", "SGD", "CHF", "KRW", "ZAR", "SEK", "NZD", "THB", "PHP", "IDR", "MYR", "VND"},
		Units:   "cash_buy、cash_sell、spot_buy、spot_sell：新台幣／每單位外幣", Note: "依幣別分列；本站 Pine request.currency_rate() 使用即期買賣中價"},
	{ID: "TaiwanStockTotalMarginPurchaseShortSale", Name: "市場融資融券", Group: "大盤資料", Global: true, MarketWide: true, Keys: []string{"name"}, Units: "融資金額及融資融券股數依 name 項目原始單位，不跨項目加總"},
	{ID: "TaiwanStockTotalInstitutionalInvestors", Name: "市場三大法人", Group: "大盤資料", Global: true, MarketWide: true, Keys: []string{"name"}, Units: "buy、sell：新台幣元"},
	{ID: "TaiwanTotalExchangeMarginMaintenance", Name: "大盤融資維持率", Group: "大盤資料", Global: true, MarketWide: true, Tier: "backer", Units: "TotalExchangeMarginMaintenance：百分點"},
	{ID: "TaiwanStockStatisticsOfOrderBookAndTrade", Name: "委託成交統計明細", Group: "大盤資料", Global: true, MarketWide: true, OnDemand: true, Frequency: "day", Keys: []string{"Time"}, Units: "保留來源累計量與金額；排除零股、鉅額及盤後等交易"},
	{ID: "TaiwanVariousIndicators5Seconds", Name: "加權指數明細", Group: "大盤資料", Global: true, MarketWide: true, OnDemand: true, Frequency: "day", Units: "TAIEX：指數點"},
	{ID: "TaiwanStockEvery5SecondsIndex", Name: "各類股指數明細", Group: "大盤資料", Global: true, MarketWide: true, OnDemand: true, Frequency: "day", Tier: "backer", Keys: []string{"time", "kind"}, Units: "price：指數點"},
	{ID: "TaiwanStockPrice", Name: "日行情", Group: "行情與估值", Core: "prices", Units: "價格：元；Trading_Volume：股；Trading_money：元", Batch: true},
	{ID: "TaiwanStockPriceAdj", Name: "還原日行情", Group: "行情與估值", Units: "價格：元；Trading_Volume：股", Batch: true},
	{ID: "TaiwanStockWeekPrice", Name: "週行情", Group: "行情與估值", Tier: "backer", Frequency: "weekly", Units: "價格：元；trading_volume：股", Batch: true},
	{ID: "TaiwanStockMonthPrice", Name: "月行情", Group: "行情與估值", Tier: "backer", Frequency: "monthly", Units: "價格：元；trading_volume：股", Batch: true},
	{ID: "TaiwanStockPER", Name: "本益比／淨值比／殖利率", Group: "行情與估值", Units: "PER、PBR：倍；dividend_yield：百分點", Batch: true},
	{ID: "TaiwanStockMarketValue", Name: "市值", Group: "行情與估值", Tier: "backer", Units: "market_value：新台幣元", Batch: true},
	{ID: "TaiwanStockMarketValueWeight", Since: "2024-10-30", Name: "市值比重", Group: "行情與估值", Tier: "backer", Units: "weight_per：百分點", Batch: true},
	{ID: "TaiwanStock10Year", Name: "官方十年線", Group: "行情與估值", Tier: "backer", Units: "close：元", Batch: true},
	{ID: "TaiwanStockPriceLimit", Name: "漲跌停價", Group: "行情與估值", Tier: "backer", Units: "價格：元；0 可能代表無漲跌幅限制", Batch: true},
	{ID: "TaiwanStockDayTrading", Name: "當日沖銷", Group: "行情與估值", Units: "Volume：股；BuyAmount、SellAmount：元", Batch: true},
	{ID: "TaiwanStockAfterHoursFixedPriceTrading", Name: "盤後定價交易", Group: "行情與估值", Tier: "backer", Units: "volume、未成交量：張（外幣 ETF 依交易單位）；金額：元", Batch: true, Since: "2004-12-24"},
	{ID: "TaiwanStockInstitutionalInvestorsBuySell", Name: "三大法人", Group: "籌碼", Keys: []string{"name"}, Units: "buy、sell：股", Core: "institutions", Batch: true},
	{ID: "TaiwanStockShareholding", Name: "外資持股／發行股數", Group: "籌碼", Units: "股數：股；持股比例：百分點", Core: "shares", Batch: true},
	{ID: "TaiwanStockBrokerDailyConcentration", Name: "主力集中度", Group: "籌碼", Tier: "sponsor", Core: "broker", Keys: []string{"top_k"}, Units: "top_buy_volume、top_sell_volume：股", Since: "2021-06-30", Note: "前十五大淨買超與淨賣超，賣超以正值列示"},
	{ID: "TaiwanStockMarginPurchaseShortSale", Name: "融資融券", Group: "籌碼", Units: "買賣／餘額：張；價格：元", Batch: true},
	{ID: "TaiwanStockMarginMaintenance", Name: "融資維持率", Group: "籌碼", Tier: "sponsor", Units: "維持率：百分點", Batch: true},
	{ID: "TaiwanStockHoldingSharesPer", Name: "股東持股分級", Group: "籌碼", Tier: "backer", Frequency: "weekly", Keys: []string{"HoldingSharesLevel"}, Units: "people：人；unit：股；percent：百分點", Batch: true},
	{ID: "TaiwanStockSecuritiesLending", Name: "借券成交", Group: "籌碼", Keys: []string{"transaction_type"}, Units: "依來源欄位：成交數量為張，費率為百分點", Batch: true},
	{ID: "TaiwanDailyShortSaleBalances", Name: "信用額度管制餘額", Group: "籌碼", Units: "股數：股", Batch: true},
	{ID: "TaiwanStockGovernmentBankBuySell", Global: true, Frequency: "day", Since: "2021-06-30", Keys: []string{"bank_name"}, Name: "八大行庫", Group: "籌碼", Tier: "sponsor", Units: "股數：股；金額：元"},
	{ID: "TaiwanStockLoanCollateralBalance", Batch: true, Name: "借貸擔保品餘額", Group: "籌碼", Tier: "sponsor", Units: "餘額：股"},
	{ID: "TaiwanStockDayTradingBorrowingFeeRate", Name: "當沖券差借券費率", Group: "籌碼", Tier: "backer", Units: "費率：百分點", Batch: true},
	{ID: "TaiwanSecuritiesTraderInfo", Name: "券商分點資訊", Group: "券商分點", Frequency: "master", Global: true, Keys: []string{"securities_trader_id"}, Units: "代號以字串保存"},
	{ID: "TaiwanStockTradingDailyReport", Name: "分點買賣價位明細", Group: "券商分點", Tier: "sponsor", Frequency: "day", Endpoint: "taiwan_stock_trading_daily_report", OnDemand: true, Keys: []string{"securities_trader_id", "price"}, Units: "buy、sell：股；price：元", Since: "2021-06-30", Note: "依代號彙總；興櫃造市商 price=0 為來源定義；買賣合計不強制平衡"},
	{ID: "TaiwanStockTradingDailyReportSecIdAgg", Name: "指定分點歷史", Group: "券商分點", Tier: "sponsor", Endpoint: "taiwan_stock_trading_daily_report_secid_agg", OnDemand: true, Keys: []string{"securities_trader_id"}, Units: "buy_volume、sell_volume：股；均價：元", Since: "2021-06-30", Note: "需同時指定股票及分點代號"},
	{ID: "TaiwanStockBlockTrade", Batch: true, Name: "鉅額成交資訊", Group: "券商分點", Tier: "sponsor", Keys: []string{"transaction_type"}, Units: "保留來源原始交易單位與金額"},
	{ID: "TaiwanStockBlockTradingDailyReport", Global: true, Name: "鉅額買賣日報", Group: "券商分點", Tier: "sponsor", OnDemand: true, Frequency: "day", Keys: []string{"securities_trader_id", "price", "transaction_type"}, Units: "保留來源買賣量與金額單位"},
	{ID: "TaiwanStockMonthRevenue", Name: "月營收", Group: "財務與營收", Frequency: "monthly", StockOnly: true, Keys: []string{"revenue_year", "revenue_month"}, Units: "revenue：新台幣元", Batch: true, Note: "營收年月與來源入庫日期分開顯示；來源未提供公司公告時間"},
	{ID: "TaiwanStockFinancialStatements", Name: "綜合損益表", Group: "財務與營收", Frequency: "quarterly", StockOnly: true, Keys: []string{"type", "origin_name"}, Units: "value：新台幣元；EPS：每股元", Batch: true, Note: "來源金額為單季，半年報公司依實際報表期間；期末日不代表公告日"},
	{ID: "TaiwanStockBalanceSheet", Name: "資產負債表", Group: "財務與營收", Frequency: "quarterly", StockOnly: true, Keys: []string{"type", "origin_name"}, Units: "value：新台幣元", Batch: true, Note: "期末餘額；期末日不代表公告日"},
	{ID: "TaiwanStockCashFlowsStatement", Name: "現金流量表", Group: "財務與營收", Frequency: "quarterly", StockOnly: true, Keys: []string{"type", "origin_name"}, Units: "value：新台幣元", Batch: true, Note: "來源為年初至當季累計，不當作單季；期末日不代表公告日"},
	{ID: "TaiwanStockDividend", Name: "股利政策", Group: "股利與事件", Frequency: "event", Keys: []string{"year", "CashExDividendTradingDate", "StockExDividendTradingDate"}, Units: "每股股利：元", Batch: true, AheadDays: 120},
	{ID: "TaiwanStockDividendResult", Name: "除權息結果", Group: "股利與事件", Frequency: "event", Units: "價格：元", Batch: true},
	{ID: "TaiwanStockCapitalReductionReferencePrice", Name: "減資參考價", Group: "股利與事件", Frequency: "event", Global: true, Units: "價格：元"},
	{ID: "TaiwanStockSplitPrice", Name: "分割參考價", Group: "股利與事件", Frequency: "event", Global: true, Units: "價格：元"},
	{ID: "TaiwanStockParValueChange", Name: "面額變更", Group: "股利與事件", Frequency: "event", Global: true, Units: "價格：元"},
	{ID: "TaiwanStockSuspended", Name: "暫停交易", Group: "股利與事件", Tier: "backer", Frequency: "event", Global: true, Units: "來源公告日期／原因"},
	{ID: "TaiwanStockDispositionSecuritiesPeriod", Name: "處置公告", Group: "股利與事件", Tier: "backer", Frequency: "event", Keys: []string{"start_date", "end_date"}, Units: "來源公告期間", Batch: true},
	{ID: "TaiwanStockDayTradingSuspension", Name: "當沖限制", Group: "股利與事件", Tier: "backer", Frequency: "event", Global: true, Units: "來源公告期間"},
	{ID: "TaiwanStockMarginShortSaleSuspension", Name: "融券回補／限制", Group: "股利與事件", Frequency: "event", Keys: []string{"start_date", "end_date"}, Units: "來源公告期間", Batch: true},
	{ID: "TaiwanStockActiveETFInfo", Name: "主動式 ETF 清單", Group: "ETF", Frequency: "master", Global: true, ETFOnly: true, Keys: []string{"stock_id"}, Units: "代號以字串保存"},
	{ID: "TaiwanStockActiveETFHolding", Name: "主動式 ETF 持股", Group: "ETF", Tier: "sponsor", ETFOnly: true, Batch: true, Keys: []string{"component_stock_id", "asset_type", "currency"}, Units: "shares：股／來源資產單位；weight_per：百分點；market_value：來源幣別", Since: "2025-05-05", Note: "未揭露市值可能為 0；負債及空方可為負值"},
	{ID: "TaiwanStockActiveETFHoldingChange", Name: "主動式 ETF 持股異動", Group: "ETF", Tier: "sponsor", ETFOnly: true, Batch: true, Keys: []string{"component_stock_id", "asset_type", "currency"}, Units: "持股變動：來源資產單位", Since: "2025-05-05"},
	{ID: "TaiwanStockIndustryChain", Tier: "backer", Name: "產業鏈分類", Group: "產業與新聞", Frequency: "master", Global: true, Keys: []string{"industry", "sub_industry"}, Units: "產業分類", Note: "歷史資金流向使用目前產業鏈分類"},
	{ID: "TaiwanStockIndustryChainMoneyFlow", Name: "產業鏈資金流向", Group: "產業與新聞", Tier: "sponsor", Frequency: "day", Global: true, Keys: []string{"industry", "sub_industry"}, Units: "trading_volume：股；trading_money：元；trading_money_pct：百分點", Note: "股票可屬多個產業鏈，比例不能跨產業加總"},
	{ID: "TaiwanStockNews", Name: "相關新聞", Group: "產業與新聞", Frequency: "day", OnDemand: true, Keys: []string{"link", "title"}, Units: "來源標題與連結"},
	{ID: "TaiwanStockKBar", Name: "官方分鐘行情", Group: "分鐘明細", Tier: "sponsor", Frequency: "day", OnDemand: true, Keys: []string{"minute"}, Units: "上市櫃 volume：張；興櫃：股；價格：元", Since: "2019-01-01", Note: "盤後 15:50 起發布，保留原始分鐘與市場別"},
	{ID: "TaiwanStockPriceTick", Name: "歷史逐筆成交", Group: "分鐘明細", Tier: "backer", Frequency: "day", OnDemand: true, Keys: []string{"Time", "deal_price", "TickType"}, Units: "上市櫃 volume：張；興櫃：股；價格：元", Since: "2018-12-07", Note: "同時同價同量可能是不同成交，逐筆不去重"},
}

//go:embed catalog_metadata.json
var metadataJSON []byte

//go:embed display_metadata.json
var displayMetadataJSON []byte

func init() {
	var display map[string]any
	json.Unmarshal(displayMetadataJSON, &display)
	var metadata map[string]struct {
		Columns        string `json:"columns"`
		UpdateSchedule string `json:"update_schedule"`
		Since          string `json:"since"`
	}
	json.Unmarshal(metadataJSON, &metadata)
	for i := range Catalog {
		d := &Catalog[i]
		d.Display = display[d.ID]
		m := metadata[d.ID]
		d.Columns = m.Columns
		d.UpdateSchedule = m.UpdateSchedule
		if m.Since != "" {
			d.Since = m.Since
		}
		d.Keys = append([]string{"date", "stock_id"}, d.Keys...)
		if d.Tier == "" {
			d.Tier = "free"
		}
		if d.Frequency == "" {
			d.Frequency = "daily"
		}
		if d.Endpoint == "" {
			d.Endpoint = "data"
		}
	}
}
func Lookup(id string) (Dataset, bool) {
	for _, d := range Catalog {
		if d.ID == id {
			return d, true
		}
	}
	return Dataset{}, false
}
func (d Dataset) Query(symbol, start, end, broker string) (url.Values, error) {
	q := url.Values{}
	if d.Endpoint == "data" {
		q.Set("dataset", d.ID)
	}
	if symbol != "" && (!d.Global || len(d.DataIDs) > 0) {
		q.Set("data_id", symbol)
	}
	if d.Endpoint == "taiwan_stock_trading_daily_report" {
		q.Set("date", start)
		return q, nil
	}
	if d.Endpoint == "taiwan_stock_trading_daily_report_secid_agg" {
		if symbol == "" || broker == "" {
			return nil, fmt.Errorf("需指定股票與券商分點代號")
		}
		q.Set("securities_trader_id", broker)
	}
	if d.Frequency != "master" {
		if start != "" {
			q.Set("start_date", start)
		}
		if d.Frequency != "day" && end != "" && (symbol != "" || d.Global) {
			q.Set("end_date", end)
		}
	}
	return q, nil
}
func (d Dataset) Applicable(kind string) bool {
	return !(d.StockOnly && kind == "etf") && !(d.ETFOnly && kind != "etf")
}
func CoreID(id string) string {
	if d, ok := Lookup(id); ok {
		return d.Core
	}
	return ""
}
func IsPermissionMessage(msg string) bool {
	msg = strings.ToLower(msg)
	return strings.Contains(msg, "your level") || strings.Contains(msg, "sponsor") || strings.Contains(msg, "backer") || strings.Contains(msg, "user level")
}
