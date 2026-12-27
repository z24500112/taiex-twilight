package research

import (
	"fmt"
	"twstock/internal/analysis"
	"twstock/internal/foreigntrust"
	"twstock/internal/industryflow"
	"twstock/internal/valuation"
)

type Field struct {
	ScreenOnly   bool   `json:"screen_only,omitempty"`
	// Position: a held stock's own value (持有報酬率…), for a strategy's
	// take-profit and stop-loss conditions alone (research-v14).
	Position bool `json:"position,omitempty"`
	// Intraday: a 盤中價 field, the day up to a time (intraday-fields-v1).
	Intraday bool `json:"intraday,omitempty"`
	DisplayUnit  string `json:"display_unit"`
	Implemented  bool   `json:"implemented"`
	ID           string `json:"id"`
	Name         string `json:"name"`
	Group        string `json:"group"`
	Unit         string `json:"unit"`
	Frequency    string `json:"frequency"`
	Source       string `json:"source"`
	Warmup       int    `json:"warmup"`
	StockOnly    bool   `json:"stock_only"`
	Availability string `json:"availability"`
	Algorithm    string `json:"algorithm"`
}

var Fields = []Field{}

func init() {
	add := func(group, unit, source, frequency string, warmup int, pairs ...string) {
		for i := 0; i < len(pairs); i += 2 {
			Fields = append(Fields, Field{ID: pairs[i], Name: pairs[i+1], Group: group, Unit: unit, Source: source, Frequency: frequency, Warmup: warmup, Availability: "正式資料完成後；分鐘策略日資料使用前一交易日", Algorithm: EngineVersion})
		}
	}
	add("價格與量能", "元", "prices / official_minutes", "bar", 1, "open", "開盤價", "high", "最高價", "low", "最低價", "close", "收盤價")
	add("持有部位", "小數比例", "回測持倉", "position", 1, "position_return", "持有報酬率", "position_drawdown", "進場後最高收盤回落")
	add("持有部位", "交易日", "回測持倉", "position", 1, "position_days", "持有天數")
	add("價格與量能", "小數比例", "prices", "daily", 1, "change_rate", "來源當日漲跌幅", "amplitude", "振幅")
	add("價格與量能", "張", "prices / official_minutes", "bar", 1, "volume_lots", "成交張數")
	add("價格與量能", "元", "prices", "daily", 1, "amount", "成交金額")
	add("價格與量能", "倍", "prices / official_minutes", "bar", 21, "volume_ratio", "成交量／前20根平均量")
	add("價格與量能", "小數比例", "prices / official_minutes", "bar", 21, "volume_ratio_pct", "平均成交量％比（前20根均量）")
	add("價格與量能", "小數比例", "正式行情／官方分鐘資料", "bar", 5, "volume_sma5_pct", "五期均量百分比（含當根）")
	add("價格與量能", "張", "正式行情／官方分鐘資料", "bar", 5, "volume_sma5_lots", "成交量均5（含當根，張）")
	add("價格與量能", "張", "正式行情／官方分鐘資料", "bar", 20, "volume_sma20_lots", "成交量均20（含當根，張）")
	add("盤中價", "元", "官方分鐘 K／即時報價", "intraday", 1, "intraday_price", "盤中價", "intraday_high", "盤中最高價", "intraday_low", "盤中最低價", "intraday_vwap", "盤中均價")
	add("盤中價", "小數比例", "官方分鐘 K／即時報價與平盤參考價", "intraday", 1, "intraday_change", "盤中漲跌幅")
	add("盤中價", "張", "官方分鐘 K／即時報價", "intraday", 1, "intraday_volume_lots", "盤中累計成交張數")
	add("盤中價", "倍", "官方分鐘 K／即時報價", "intraday", 6, "intraday_volume_ratio", "盤中量比（對前5日同時段）")
	add("技術指標", "元", "未還原正式價格", "bar", 20, "sma", "簡單移動平均線 SMA", "ema", "指數移動平均線 EMA", "boll_upper", "布林上軌", "boll_middle", "布林中軌", "boll_lower", "布林下軌", "atr", "平均真實波幅 ATR")
	add("技術指標", "小數比例", "未還原正式價格", "bar", 20, "bias", "價格乖離率", "bandwidth", "布林帶寬（國際）", "bandwidth_lower", "布林帶寬（下軌）")
	add("技術指標", "位階", "未還原正式價格", "bar", 20, "boll_position", "布林位階")
	add("技術指標", "小數比例", "未還原正式價格", "bar", 21, "ma20_slope", "月線斜率")
	add("技術指標", "布林值", "未還原正式價格", "bar", 139, "squeeze", "布林帶寬壓縮")
	add("技術指標", "布林值", "未還原正式價格", "bar", 81, "boll_bull_horn", "布林多喇叭", "boll_bear_horn", "布林空喇叭")
	add("技術指標", "0～100", "未還原正式價格", "bar", 9, "k", "隨機指標 K", "d", "隨機指標 D", "rsv", "未成熟隨機值 RSV", "rsi", "相對強弱指標 RSI")
	add("技術指標", "元", "未還原正式價格", "bar", 34, "dif", "快慢指數均線差 DIF", "macd_signal", "MACD 訊號線", "osc", "MACD 柱狀差值 OSC")
	add("法人與主力", "股", "institutional / effective_broker_daily", "daily", 1, "foreign_net", "外資淨買賣超（含外資自營）", "trust_net", "投信淨買賣超", "dealer_net", "自營商淨買賣超", "broker_net", "前15大分點主力淨買賣超")
	add("法人與主力", "小數比例", "正式法人／主力與有效歷史股數", "daily", 5, "trust_volume3", "投信近3日淨買賣超占成交量", "foreign_volume", "外資淨買賣超占成交量", "trust_volume", "投信淨買賣超占成交量", "dealer_volume", "自營商淨買賣超占成交量", "m1", "近1日主力淨買超占成交量", "m5", "近5日主力淨買超占成交量", "m10", "近10日主力淨買超占成交量", "m20", "近20日主力淨買超占成交量")
	for _, actor := range []struct{ id, name string }{{"foreign", "外資（含外資自營）"}, {"trust", "投信"}, {"broker", "主力（每日前15名累計）"}} {
		for _, n := range chipPeriods {
			add("法人與主力", "張", "正式法人／主力", "daily", n, fmt.Sprintf("%s_net_lots%d", actor.id, n), fmt.Sprintf("%s近%d日淨買賣超（張）", actor.name, n))
			add("法人與主力", "小數比例", "正式法人／主力與有效歷史股數", "daily", n, fmt.Sprintf("%s_capital%d", actor.id, n), fmt.Sprintf("%s近%d日淨買賣超占股本（%%）", actor.name, n))
		}
	}

	for _, n := range chipPeriods {
		add("區間主力", "張", "完整分點日明細", "daily", n, fmt.Sprintf("broker_interval_lots%d", n), fmt.Sprintf("區間前15名主力近%d日淨買超（張）", n))
		add("區間主力", "小數比例", "完整分點日明細與有效歷史股數", "daily", n, fmt.Sprintf("broker_interval_capital%d", n), fmt.Sprintf("區間前15名主力近%d日占股本（%%）", n))
	}
	for _, actor := range []struct{ id, name string }{{"foreign", "外資（含外資自營）"}, {"trust", "投信"}, {"broker", "區間前15名主力"}} {
		for _, n := range chipPeriods {
			add("籌碼整張累計", "張", "正式法人／完整分點日明細", "daily", n, wholeChipID(actor.id, n, false), fmt.Sprintf("%s近%d日淨買賣超（整張累計，張）", actor.name, n))
			add("籌碼整張累計", "小數比例", "正式法人／完整分點日明細與有效歷史股數", "daily", n, wholeChipID(actor.id, n, true), fmt.Sprintf("%s近%d日占股本（整張累計，%%）", actor.name, n))
		}
	}
	for _, n := range foreigntrust.Periods {
		add("法人與主力", "小數比例", "正式法人每日買進／賣出股數／截止日有效歷史股數", "daily", 1, ForeignTrustID(n, false), fmt.Sprintf("外資＋投信近%d日買超占股本（外投本比）", n))
		add("法人與主力", "名", "全部上市、上櫃股票的外投本比", "daily", 1, ForeignTrustID(n, true), fmt.Sprintf("%d日外投本比全市場排名", n))
	}
	add("法人與主力", "交易日（賣超為負）", "institutional / effective_broker_daily", "daily", 1, "foreign_days", "外資連續買賣超天數", "trust_days", "投信連續買賣超天數", "dealer_days", "自營商連續買賣超天數", "broker_days", "主力連續買賣超天數")
	add("其他籌碼", "張", "TaiwanStockMarginPurchaseShortSale", "daily", 1, "margin_balance", "融資餘額", "short_balance", "融券餘額", "margin_change", "融資餘額增減", "short_change", "融券餘額增減")
	add("其他籌碼", "小數比例", "FinMind 籌碼資料", "daily", 1, "foreign_holding", "外資持股比例")
	add("大戶持股（週）", "小數比例", "集保持股分級原始股數", "weekly", 1, "large_holder", "400張以上大戶持股比例", "large_holder1000", "1,000張以上大戶持股比例")
	add("大戶持股（週）", "百分點", "集保持股分級原始股數", "weekly", 1, "large_holder_change400", "400張以上大戶每週增減", "large_holder_change1000", "1,000張以上大戶每週增減")
	add("其他籌碼", "股", "FinMind 籌碼資料", "daily", 1, "lending", "借券成交股數", "bank_net", "八大行庫淨買賣超")
	add("估值與基本面", "倍", "TaiwanStockPER", "daily", 1, "per", "本益比 PER", "pbr", "股價淨值比 PBR")
	add("估值與基本面", "小數比例", "TaiwanStockPER", "daily", 1, "dividend_yield", "殖利率")
	add("估值與基本面", "元", "TaiwanStockMarketValue", "daily", 1, "market_value", "已公布市值")
	add("估值與基本面", "元", "具公告證據的 FinMind 財務資料", "published", 1, "revenue", "月營收", "eps", "每股盈餘 EPS", "operating_cashflow", "營業活動現金流")
	add("估值與基本面", "小數比例", "具公告證據的 FinMind 財務資料", "published", 1, "revenue_mom", "月營收月增率", "revenue_yoy", "月營收年增率", "gross_margin", "毛利率", "operating_margin", "營業利益率", "net_margin", "淨利率", "roe", "股東權益報酬率 ROE", "roa", "資產報酬率 ROA", "debt_ratio", "負債比率")
	for _, f := range valuationFields {
		add("公司估值", "小數比例", "個股頁估值（財報、月營收、FactSet 共識與歷史倍數）", "daily", 1, f.id, f.name)
	}
	for _, f := range industryFields {
		add("產業資金流向", f.unit, "資金流向頁（行情、三大法人、主力分點與產業分類）", "daily", 1, f.id, f.name)
	}
	add("事件及市場", "日", "官方掛牌事件", "daily", 1, "listing_days", "掛牌經過日數")
	add("事件及市場", "分類", "當時市場紀錄", "daily", 1, "market", "市場別", "industry", "具歷史證據的產業分類")
	add("事件及市場", "布林值", "官方公告／交易資格", "daily", 1, "suspended", "停止交易", "terminated", "已終止交易", "disposition", "處置期間", "ex_dividend", "除權息日", "daytrade_eligible", "當沖資格")
	for _, m := range marketIndices {
		add("大盤", "點", m.Name+"正式日線", "daily", 1, m.ID+"_close", m.Name+"收盤")
		for _, n := range marketPeriods {
			add("大盤", "點", m.Name+"正式日線", "daily", 1, fmt.Sprintf("%s_sma%d", m.ID, n), fmt.Sprintf("%s %d 日均線", m.Name, n))
		}
	}
	for i := range Fields {
		f := &Fields[i]
		f.Implemented = true
		if _, n, ok := marketField(f.ID); ok {
			f.Availability = "指數當天的正式收盤，每檔股票同一天的值相同；資料自 2020-11-19 起。當沖使用前一交易日的數值"
			if n > 0 {
				f.Availability = fmt.Sprintf("指數最近 %d 個交易日正式收盤的簡單平均（含當天），每檔股票同一天的值相同；需 %d 個指數交易日，資料自 2020-11-19 起。當沖使用前一交易日的數值", n, n)
			}
		}
		if f.Frequency == "intraday" {
			f.Intraday = true
			f.Algorithm = IntradayAlgorithm
			f.Availability = "選一個時間點，取當天開盤到該時間為止的值；過去日期用官方 1 分鐘 K，今天盤中用每 10 秒的即時報價。條件用到盤中欄位時，其他日資料一律取前一交易日。到該時間前沒有成交、分鐘資料有未確認缺段時為未知"
			switch f.ID {
			case "intraday_change":
				f.Availability += "。漲跌幅以當日平盤參考價計算，除權息日已調整"
			case "intraday_vwap":
				f.Availability += "。過去日期的官方分鐘 K 沒有成交金額，均價以每分鐘收盤價依成交量加權近似；今天盤中用交易所均價"
			case "intraday_high", "intraday_low":
				f.Availability += "。今天盤中選過去的時間點時，最高、最低來自每 10 秒的取樣，可能漏掉瞬間高低"
			case "intraday_volume_ratio":
				f.Availability += "。量比＝到該時間的累計量 ÷ 前 5 個交易日同一時間累計量的平均，前 5 日資料須完整"
			}
		}
		if f.Frequency == "position" {
			f.Position = true
			f.Availability = "只能用在策略的停利、停損條件：依回測中這檔持股當天收盤計算，不能往前取值或做期間統計"
		}
		if f.ID == "boll_bull_horn" || f.ID == "boll_bear_horn" {
			f.Availability = "快速選股採 P2 布林 20 期、2 倍標準差。前一根帶寬排名 ≤ 20%，當根收盤達到上升的上軌為多喇叭，達到下降的下軌為空喇叭。回看 60／120 根分別需要 81／141 根有效 K 棒。"
		}
		if chartVolumePeriod(f.ID) > 0 {
			f.Algorithm = ChartVolumeAlgorithm
			f.Availability = "與圖表一致：包含當根的固定5／20根成交量平均；日線用日K，當沖用所選週期已完成的官方分鐘K。百分比＝當根成交量／均5；均量以張顯示。有效零量計入，未確認缺段重新暖機，均5為零時百分比未知"
		}
		f.DisplayUnit = f.Unit
		if f.Unit == "小數比例" {
			f.DisplayUnit = "%"
		}
		if f.ID == "industry" || f.ID == "disposition" || f.ID == "ex_dividend" {
			f.Implemented = false
			f.Availability = "尚未完成可驗證的歷史資料介接；計算結果為未知"
		}
		if f.Frequency == "published" {
			f.StockOnly = true
			f.Availability = "依法定申報期限取值：月營收自次月 10 日、季報自 5/15、8/14、11/14、年報自次年 3/31 起（金融業第一至三季為 5/30、8/31、11/29）；本站更早取得的自取得日起。財報更正後以最新數字計算"
		}
		if f.ID == "industry" {
			f.Availability = "必須有歷史有效期間證據，不以目前產業回填"
		}
		if holderField(f.ID) {
			f.ScreenOnly = true
			f.Algorithm = "tdcc-raw-units-v1"
			f.Availability = "快速選股依截止日以前最近統計週對齊；週增減比較前一週。歷史發布時間未驗證，僅供研究選股，不可正式回測"
		}
		if f.ID == "operating_cashflow" {
			f.Name = "營業活動現金流（年初至今累計）"
		}
		if f.ID == "roe" || f.ID == "roa" {
			f.Availability += "；單季淨利／期初與期末平均權益或資產，不年化"
		}
		if f.ID == "boll_position" {
			f.Availability = "布林 20 期、2 倍標準差：月線（中軌）為 0，上軌為 10，下軌為 -10，依收盤價線性換算；收盤在通道外時超過 ±10。需 20 根有效 K 棒"
		}
		if f.ID == "bandwidth" {
			f.Availability = "布林 20 期、2 倍標準差：（上軌 − 下軌）÷ 中軌，以 % 表示，是國際通用的算法。需 20 根有效 K 棒"
		}
		if f.ID == "bandwidth_lower" {
			f.Availability = "布林 20 期、2 倍標準差：（上軌 − 下軌）÷ 下軌，以 % 表示；下軌小於等於 0 時為未知。需 20 根有效 K 棒。個股頁與當沖頁的色階：5% 以下綠底白字、5.01～9.99% 綠字、10～19.99% 紅字、20% 以上紅底白字（可做逆勢）"
		}
		if f.ID == "ma20_slope" {
			f.Availability = "月線（20 期簡單均線）今日／昨日 − 1，以 % 表示。需 21 根有效 K 棒"
		}
		if f.ID == "m10" {
			f.Warmup = 10
		}
		if f.ID == "m20" {
			f.Warmup = 20
		}
		if _, capital, ok := intervalField(f.ID); ok {
			f.Name += " · 精算"
			f.StockOnly = capital
			f.Algorithm = "broker-interval-top15-v1"
			f.Availability = "整段期間分點重新排名；缺少完整日明細為未知。當沖使用前一交易日正式資料"
		}
		if f.ID == "m1" || f.ID == "m5" || f.ID == "m10" || f.ID == "m20" {
			f.Name += "（每日前15名累計）"
		}
		if chip, ok := chipFieldByID(f.ID); ok {
			f.Name += " · 精算"
			f.StockOnly = chip.Capital
			f.Algorithm = "daily-chip-capital-v1"
			f.Availability = "包含截止日的市場交易日；不跳過缺漏日。當沖使用前一交易日正式籌碼"
		}
		if n, rank, ok := foreignTrustField(f.ID); ok {
			f.StockOnly = true
			f.Algorithm = foreigntrust.Algorithm
			f.Availability = fmt.Sprintf("外資（含外資自營）與投信每日買進、賣出各自捨去不足一張後相減，近 %d 個市場交易日合計，除以截止日有效發行股數；有法人資料而該股當日沒有法人買賣時以 0 計。", n)
			if rank {
				f.Availability += "排名是當日全部上市、上櫃股票由大到小的名次（第 1 名占股本最高），不受選股範圍影響；選「小於等於」並輸入 15 即前 15 名。"
			}
			f.Availability += foreigntrust.First + " 起提供，ETF 不適用；當沖使用前一交易日的數值"
		}
		if v, ok := valuationFieldByID(f.ID); ok {
			f.StockOnly, f.ScreenOnly = true, true
			f.Algorithm = ValuationAlgorithm
			f.Availability = v.note + "。只用當天已公開的資料，每天盤後計算，" + valuation.First + " 起提供。這是模型估算，過去的檢驗顯示不能預測漲跌；僅供快速選股，不能用於交易策略；ETF 不適用"
		}
		if v, ok := industryFieldByID(f.ID); ok {
			f.StockOnly, f.ScreenOnly = true, true
			f.Algorithm = industryflow.PlacesAlgorithm
			f.Availability = v.note + "。和「資金流向」頁的近 5 天合計相同，每天收盤後計算，" + industryflow.First + " 起提供；盤中執行時用前一個交易日的數字。過去的日子也用目前的產業分類，所以僅供快速選股，不能用於交易策略；ETF 不適用"
		}
		if chip, ok := wholeChipFieldByID(f.ID); ok {
			f.StockOnly = chip.Capital
			f.Algorithm = analysis.InstitutionLotVersion
			f.Source = "正式法人每日買進／賣出股數"
			f.Availability = "與圖表整張累計一致：每日買進、賣出各自捨去不足一張後累計；外資先合併外資自營。此為本站口徑，未經他牌法人畫面驗證"
			if chip.Participant == "broker" {
				f.Algorithm = analysis.BrokerIntervalLotVersion
				f.Source = "完整分點日明細"
				f.Availability = "與圖表區間重新排名＋整張累計一致：分點每日合併全部價位，買賣各自取整張，跨日累計後重選買超／賣超前15名；缺完整分點日明細為未知"
			}
			f.Availability += "。包含截止日的市場交易日，不跳過缺日；當沖使用前一交易日正式籌碼"
			if chip.Capital {
				f.Source += "／截止日有效歷史股數"
				f.Availability += "。期間整張淨股數除以截止日有效發行股數（分母不取整）；ETF不適用，輸入1代表1%"
			}
		}
	}
}
func FieldByID(id string) (Field, bool) {
	for _, f := range Fields {
		if f.ID == id {
			return f, true
		}
	}
	return Field{}, false
}

func NeededFields(d Definition) map[string]bool {
	out := map[string]bool{}
	var walk func(Condition)
	walk = func(c Condition) {
		if c.Left.Field != "" {
			out[c.Left.Field] = true
		}
		if c.Right.Field != "" {
			out[c.Right.Field] = true
		}
		for _, ch := range c.Children {
			walk(ch)
		}
	}
	walk(d.Entry)
	walk(d.Exit)
	for _, set := range d.Sets {
		walk(set.Entry)
		walk(set.Exit)
		for _, c := range []*Condition{set.TakeProfitIf, set.StopLossIf, set.HoldIf, set.AddIf} {
			if c != nil {
				walk(*c)
			}
		}
	}
	out[d.Sort.Field] = true
	// A held position's fields load nothing.
	for key := range out {
		if f, _ := FieldByID(key); f.Position {
			delete(out, key)
		}
	}
	return out
}
