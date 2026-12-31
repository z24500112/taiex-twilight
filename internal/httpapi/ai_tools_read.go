package httpapi

import (
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"twstock/internal/aiauth"
	"twstock/internal/industryflow"
	"twstock/internal/research"
	"twstock/internal/store"
)

// 查詢: the tools that only look.

var aiStockParam = aiParam{Name: "symbol", Type: "string", Text: "股票代號或名稱，例如 2330 或 台積電", Required: true}

var aiReadTools = []aiTool{
	{Name: "find_stock", Title: "找股票", Scope: aiauth.ScopeRead,
		Text: "用代號或名稱的一部分找股票或 ETF；也可以不填 query，列出有某種籌碼訊號的股票。要用條件篩選請改用 run_screening。",
		Params: []aiParam{{Name: "query", Type: "string", Text: "代號或名稱的一部分"}, {Name: "signal", Type: "string", Text: "只列有這種籌碼訊號的", Enum: []string{"閃電發動點", "續抱", "主力斜率改善", "籌碼轉空"}},
			{Name: "market", Type: "string", Text: "只列這個市場", Enum: []string{"上市", "上櫃", "興櫃"}}, {Name: "page", Type: "integer", Text: "第幾頁，每頁 50 檔"}}, Run: aiFindStock},
	{Name: "stock_overview", Title: "個股總覽", Compact: true, Scope: aiauth.ScopeRead,
		Text:   "一檔股票的現況：最近收盤與漲跌、外資與投信近 5 日買賣超、主力近 1／5／10／20 日買賣超（張）、外投本比名次、籌碼訊號、估值摘要。先用這個，不夠再查其他工具。",
		Params: []aiParam{aiStockParam}, Run: aiStockOverview},
	{Name: "stock_prices", Title: "歷史日 K", Compact: true, Scope: aiauth.ScopeRead,
		Text: "一檔股票每天的開高低收、成交張數，以及外資、投信、主力買賣超（張）。預設最近 60 天，也可指定起訖日；unit 可改成週或月。未還原權息。",
		Params: []aiParam{aiStockParam, {Name: "start", Type: "string", Text: "開始日期 YYYY-MM-DD"}, {Name: "end", Type: "string", Text: "結束日期 YYYY-MM-DD，預設最近交易日"},
			{Name: "unit", Type: "string", Text: "每筆代表多久", Enum: []string{"日", "週", "月"}}}, Run: aiStockPrices},
	{Name: "stock_minutes", Title: "分鐘 K", Scope: aiauth.ScopeRead,
		Text: "一檔股票某一天的分鐘 K 線。",
		Params: []aiParam{aiStockParam, {Name: "date", Type: "string", Text: "日期 YYYY-MM-DD，預設最近有資料的一天"},
			{Name: "minutes", Type: "integer", Text: "每根幾分鐘：1、5、10、15、30、60，預設 30"}}, Run: aiStockMinutes},
	{Name: "stock_chips", Title: "個股籌碼", Compact: true, Scope: aiauth.ScopeRead,
		Text: "一檔股票的籌碼。view：主力分點＝近 period 日買超與賣超前 15 大券商分點、張數與均價；大戶持股＝每週 400 張與 1,000 張以上大戶、散戶的持股比例；各類持股＝董監、外資、投信、自營商、融資等持股張數與占比；融資融券＝每日餘額與占股本比；訊號紀錄＝過去每天的籌碼訊號。",
		Params: []aiParam{aiStockParam, {Name: "view", Type: "string", Text: "要看哪一種", Required: true, Enum: []string{"主力分點", "大戶持股", "各類持股", "融資融券", "訊號紀錄"}},
			{Name: "period", Type: "integer", Text: "主力分點的天數：1、5、10、20、30，預設 5"}}, Run: aiStockChips},
	{Name: "stock_company", Title: "公司與估值", Scope: aiauth.ScopeRead,
		Text:   "公司基本資料、近幾季獲利、月營收與本站的估值（合理價區間、本益比、法人預估）。估值是模型估算，不是投資建議。",
		Params: []aiParam{aiStockParam, {Name: "view", Type: "string", Text: "要看哪一部分，預設估值", Enum: []string{"估值", "公司資料", "獲利", "月營收", "法人預估"}}}, Run: aiStockCompany},
	{Name: "stock_dataset", Title: "個股原始資料", Scope: aiauth.ScopeRead,
		Text: "其他工具沒有的個股資料，例如股利、財報三表、借券、庫藏股。不填 dataset 會列出有哪些資料；填代號就回傳內容，最新的在前。",
		Params: []aiParam{aiStockParam, {Name: "dataset", Type: "string", Text: "資料代號，從清單取得"}, {Name: "start", Type: "string", Text: "開始日期 YYYY-MM-DD"},
			{Name: "end", Type: "string", Text: "結束日期 YYYY-MM-DD"}, {Name: "page", Type: "integer", Text: "第幾頁，每頁 50 筆"}}, Run: aiStockDataset},
	{Name: "live_quotes", Title: "即時報價", Compact: true, Scope: aiauth.ScopeRead,
		Text:   "盤中最新報價，最多 50 檔。收盤後或假日沒有即時報價時，會回傳最近收盤價。",
		Params: []aiParam{{Name: "symbols", Type: "array", Items: "string", Text: "股票代號，例如 [\"2330\",\"2317\"]", Required: true}}, Run: aiLiveQuotes},
	{Name: "market_overview", Title: "大盤與盤後總覽", Compact: true, Scope: aiauth.ScopeRead,
		Text: "加權指數、櫃買指數、臺指期的最新數字，籌碼訊號的檔數分布，以及大盤 R4 判讀。", Run: aiMarketOverview},
	{Name: "market_history", Title: "指數與期貨歷史", Scope: aiauth.ScopeRead,
		Text: "加權指數、櫃買指數或臺指期近月的日線。",
		Params: []aiParam{{Name: "market", Type: "string", Text: "哪一個", Required: true, Enum: []string{"加權指數", "櫃買指數", "臺指期"}},
			{Name: "days", Type: "integer", Text: "最近幾天，預設 60，最多 500"}}, Run: aiMarketHistory},
	{Name: "market_news", Title: "財經新聞", Scope: aiauth.ScopeRead,
		Text: "最近的投顧、台股與國際財經新聞標題與連結。",
		Params: []aiParam{{Name: "feed", Type: "string", Text: "哪一類，預設投顧", Enum: []string{"投顧", "台股", "國際財經", "國際", "英文"}},
			{Name: "query", Type: "string", Text: "只列標題含這個字的"}}, Run: aiMarketNews},
	{Name: "market_calendar", Title: "股市行事曆", Scope: aiauth.ScopeRead,
		Text:   "臺股哪幾天休市、原因與恢復開盤的日子（國定假日、春節、颱風），以及期貨結算日、營收與財報截止日、會員自選股的除權息日與法說會。問明天有沒有開市、下次休市是什麼時候，都用這個。",
		Params: []aiParam{{Name: "from", Type: "string", Text: "起日 YYYY-MM-DD，預設今天"}, {Name: "to", Type: "string", Text: "迄日 YYYY-MM-DD，預設起日後 60 天，最多 400 天"}}, Run: aiMarketCalendar},
	{Name: "industry_flow", Title: "資金流向", Scope: aiauth.ScopeRead,
		Text:   "錢往哪些產業集中：每個產業近 5 日的成交占比變化、漲跌、法人與主力買賣超（億元）與名次。填 industry 會改列這個產業的股票。",
		Params: []aiParam{{Name: "date", Type: "string", Text: "日期 YYYY-MM-DD，預設最近一天"}, {Name: "industry", Type: "string", Text: "產業名稱，例如 半導體業"}}, Run: aiIndustryFlow},
	{Name: "heatmap", Title: "熱力圖", Scope: aiauth.ScopeRead,
		Text:   "某一天各產業的漲跌與成交金額，以及漲最多、跌最多、成交最多的股票。可看最近 20 個交易日。",
		Params: []aiParam{{Name: "date", Type: "string", Text: "日期 YYYY-MM-DD，預設最新"}, {Name: "industry", Type: "string", Text: "只看這個產業"}}, Run: aiHeatmap},
	{Name: "disposition", Title: "處置股", Scope: aiauth.ScopeRead,
		Text:   "處置中的股票，以及隔日可能被處置的推論名單（高／中／低）。填 symbol 會改查這檔股票的注意與處置紀錄；verification 為 true 看過去推論準不準。推論不是交易所公告。",
		Params: []aiParam{{Name: "verification", Type: "boolean", Text: "看過去推論的驗證結果"}, {Name: "date", Type: "string", Text: "日期 YYYY-MM-DD，預設最新"}, {Name: "symbol", Type: "string", Text: "股票代號或名稱"}}, Run: aiDisposition},
	{Name: "daytrade_list", Title: "隔日當沖名單", Scope: aiauth.ScopeRead,
		Text:   "隔日當沖參考名單：作多與作空，含收盤價、漲跌幅、周轉率、布林位階與月線斜率。",
		Params: []aiParam{{Name: "date", Type: "string", Text: "日期 YYYY-MM-DD，預設最新"}}, Run: aiDaytrade},
	{Name: "find_fields", Title: "搜尋條件欄位", Compact: true, Scope: aiauth.ScopeRead,
		Text:   "找選股、策略與通知條件可以用的欄位代號、名稱與單位。用中文關鍵字搜尋，例如 外資、均線、營收；不填會列出分類。同時說明條件怎麼寫。",
		Params: []aiParam{{Name: "query", Type: "string", Text: "關鍵字，可用空白分開多個"}, {Name: "group", Type: "string", Text: "只看這個分類"}}, Run: aiFindFields},
	{Name: "my_items", Title: "我的東西", Compact: true, Scope: aiauth.ScopeRead,
		Text: "列出會員自己存的東西；填 id 看其中一個的完整內容（選股範本與策略的條件、腳本的程式碼、通知內容）。",
		Params: []aiParam{{Name: "kind", Type: "string", Text: "哪一種", Required: true, Enum: []string{"選股範本", "策略", "Pine腳本", "自選股", "個股提醒", "通知規則", "腳本通知", "規則組合", "任務通知", "通知紀錄"}},
			{Name: "id", Type: "integer", Text: "編號，看單一內容時填"}}, Run: aiMyItems},
	{Name: "shared_items", Title: "會員分享", Scope: aiauth.ScopeRead,
		Text:   "其他會員分享的選股範本、策略、Pine 腳本或回測報告。",
		Params: []aiParam{{Name: "kind", Type: "string", Text: "哪一種", Required: true, Enum: []string{"選股範本", "策略", "Pine腳本", "回測"}}, {Name: "id", Type: "integer", Text: "編號，看單一內容時填"}}, Run: aiSharedItems},
	{Name: "screening_result", Title: "選股結果", Compact: true, Scope: aiauth.ScopeRead,
		Text: "快速選股的結果。不填 id 列出最近的執行紀錄；填 id 回傳符合的股票。還在跑時會等一下再回答。填 symbol 看這檔股票符合或不符合的原因。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "執行編號"}, {Name: "date", Type: "string", Text: "多天的選股要看哪一天 YYYY-MM-DD"},
			{Name: "status", Type: "string", Text: "哪一類，預設符合", Enum: []string{"符合", "不符合", "資料不足"}}, {Name: "symbol", Type: "string", Text: "股票代號"}, {Name: "page", Type: "integer", Text: "第幾頁，每頁 50 檔"}}, Run: aiScreeningResult},
	{Name: "backtest_result", Title: "回測結果", Compact: true, Scope: aiauth.ScopeRead,
		Text: "策略回測的結果。不填 id 列出最近的回測；填 id 看績效摘要，或用 view 看交易明細、每月報酬、分析、提醒與條件。填 batch 看一份規則組合比較裡每一組的成績。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "回測編號"}, {Name: "batch", Type: "integer", Text: "組合比較編號，填了就不用填 id"}, {Name: "view", Type: "string", Text: "要看哪一部分，預設摘要", Enum: []string{"摘要", "交易", "每月報酬", "分析", "提醒", "策略內容"}},
			{Name: "symbol", Type: "string", Text: "交易只看這檔股票"}, {Name: "page", Type: "integer", Text: "第幾頁"}}, Run: aiBacktestResult},
	{Name: "script_result", Title: "Pine 腳本執行結果", Scope: aiauth.ScopeRead,
		Text: "Pine 腳本對很多股票執行的結果。source 選 腳本通知（每天排程或試算）或 Pine選股器。不填 id 列出最近的執行紀錄。",
		Params: []aiParam{{Name: "source", Type: "string", Text: "哪一種執行", Required: true, Enum: []string{"腳本通知", "Pine選股器"}}, {Name: "id", Type: "integer", Text: "執行編號"},
			{Name: "rule", Type: "integer", Text: "腳本通知的編號，列紀錄時填"}, {Name: "text", Type: "string", Text: "只列畫出這段文字的股票"}}, Run: aiScriptResult},
	{Name: "task_status", Title: "任務進度", Scope: aiauth.ScopeRead,
		Text:   "會員自己的選股、回測與腳本計算進度。wait 為 true 時最多等 45 秒，直到指定的任務完成。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "任務編號，不填列出最近的"}, {Name: "wait", Type: "boolean", Text: "等它完成"}}, Run: aiTaskStatus},
	{Name: "data_status", Title: "資料到齊了嗎", Scope: aiauth.ScopeRead,
		Text:   "最近交易日各項資料更新到哪一天。填 symbol 看這檔股票的資料缺口。",
		Params: []aiParam{{Name: "symbol", Type: "string", Text: "股票代號"}}, Run: aiDataStatus},
}

func aiFindStock(c *aiCall) (any, error) {
	c.detail = strings.TrimSpace(c.text("query") + " " + c.text("signal"))
	if c.detail == "" {
		return nil, aiProblem{"請給 query（代號或名稱）或 signal（籌碼訊號）"}
	}
	signal := ""
	for id, name := range aiSignalNames {
		if name == c.text("signal") {
			signal = id
		}
	}
	market := map[string]string{"上市": "twse", "上櫃": "tpex", "興櫃": "emerging"}[c.text("market")]
	m, err := c.get("/instruments", "q", c.text("query"), "signal", signal, "market", market, "page", strconv.Itoa(c.number("page", 1, 1, 1000)), "page_size", "50", "columns", "none")
	if err != nil {
		return nil, err
	}
	out := []any{}
	for _, row := range aiRows(m["items"]) {
		r := aiMap(row)
		out = append(out, map[string]any{"代號": r["symbol"], "名稱": r["name"], "市場": aiMarket(r["market"]), "產業": r["industry"], "類別": r["kind"], "收盤價": r["close"], "漲跌": r["change"], "下市日": r["delisted_on"]})
	}
	if len(out) == 0 {
		return "找不到「" + c.detail + "」。", nil
	}
	return map[string]any{"資料日": m["date"], "總數": m["total"], "股票": out}, nil
}

func aiStockOverview(c *aiCall) (any, error) {
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	out := map[string]any{"代號": symbol, "名稱": info["name"], "市場": aiMarket(info["market"]), "產業": info["industry"], "上市櫃日": info["listed_on"], "下市日": info["delisted_on"],
		"股本億元": aiYi(info["paid_capital"]), "網頁": c.page("symbol=" + symbol)}
	list, err := c.get("/instruments", "q", symbol, "page_size", "20", "columns", "none")
	if err != nil {
		return nil, err
	}
	for _, row := range aiRows(list["items"]) {
		r := aiMap(row)
		if aiString(r["symbol"]) != symbol {
			continue
		}
		metrics := aiMap(r["metrics"])
		out["行情"] = map[string]any{"日期": r["price_date"], "收盤價": r["close"], "漲跌": r["change"], "成交張數": aiLots(r["volume"]), "成交金額億元": aiYi(r["amount"])}
		out["主力買賣超張數"] = map[string]any{"近1日": metrics["broker_lots_1"], "近5日": metrics["broker_lots_5"], "近10日": metrics["broker_lots_10"], "近20日": metrics["broker_lots_20"]}
		both := map[string]any{}
		for _, n := range []string{"1", "5", "10", "20"} {
			both["近"+n+"日"] = map[string]any{"張數": r["ft_lots"+n], "占股本%": aiPercent(r["ft_ratio"+n]), "全市場名次": r["ft_rank"+n]}
		}
		out["外資加投信買賣超"] = both
		out["籌碼訊號"] = map[string]any{"SOP": aiSignalNames[aiString(r["list_signal"])], "短線方向": aiDirectionNames[aiString(r["direction"])]}
		out["估值摘要"] = map[string]any{"比中性合理價低%": aiPercent(r["val_discount"]), "預估本益比在近五年的位置%": aiPercent(r["val_river"]), "未來四季每股盈餘成長%": aiPercent(r["val_growth"]), "股東權益報酬率%": aiPercent(r["val_roe"]), "說明": aiNotAdvice}
		out["在自選股"] = r["watched"]
	}
	if m, err := c.get("/indicators/" + url.PathEscape(symbol)); err == nil && m["kind"] != "etf" {
		out["法人近5日"] = map[string]any{"起": m["window_from"], "迄": m["date"], "外資買賣超張": aiLots(m["foreign_net_shares"]), "投信買賣超張": aiLots(m["trust_net_shares"]),
			"外資占股本%": aiPercent(m["foreign_ratio"]), "投信占股本%": aiPercent(m["trust_ratio"]), "缺資料的日子": m["foreign_missing"]}
	}
	return out, nil
}

var aiSignalNames = map[string]string{"launch": "閃電發動點", "hold": "續抱", "improve": "主力斜率改善", "bearish": "籌碼轉空", "none": "無訊號", "insufficient": "資料不足"}
var aiDirectionNames = map[string]string{"bullish": "偏多", "bearish": "偏空", "neutral": "中立", "long": "偏多", "short": "偏空", "insufficient": "資料不足"}

func aiStockPrices(c *aiCall) (any, error) {
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	start, err := c.date("start")
	if err != nil {
		return nil, err
	}
	end, err := c.date("end")
	if err != nil {
		return nil, err
	}
	unit := c.text("unit")
	asked := start != ""
	if !asked && (unit == "週" || unit == "月") {
		from := time.Now()
		if end != "" {
			from, _ = time.Parse(time.DateOnly, end)
		}
		start = from.AddDate(-2, 0, 0).Format(time.DateOnly)
	}
	m, err := c.get("/prices/"+url.PathEscape(symbol), "start", start, "end", end)
	if err != nil {
		return nil, err
	}
	rows := aiRows(m["items"])
	if !asked && unit != "週" && unit != "月" {
		rows = rows[max(0, len(rows)-60):]
	}
	out := []any{}
	var last map[string]any
	key := ""
	for _, row := range rows {
		r := aiMap(row)
		day := map[string]any{"日期": r["date"], "開": r["open"], "高": r["high"], "低": r["low"], "收": r["close"], "漲跌": r["change"], "成交張": aiLots(r["volume"]),
			"外資張": aiLots(r["foreign_net"]), "投信張": aiLots(r["trust_net"]), "主力張": aiLots(r["broker_net"])}
		if unit != "週" && unit != "月" {
			out = append(out, day)
			continue
		}
		at, _ := time.Parse(time.DateOnly, aiString(r["date"]))
		year, week := at.ISOWeek()
		k := at.Format("2006-01")
		if unit == "週" {
			k = fmt.Sprintf("%d-%02d", year, week)
		}
		if k != key {
			key, last = k, day
			delete(day, "漲跌")
			last["天數"] = 1
			out = append(out, last)
			continue
		}
		last["迄"], last["收"], last["天數"] = day["日期"], day["收"], last["天數"].(int)+1
		for name, more := range map[string]func(a, b float64) float64{"高": func(a, b float64) float64 { return max(a, b) }, "低": func(a, b float64) float64 { return min(a, b) },
			"成交張": aiSum, "外資張": aiSum, "投信張": aiSum, "主力張": aiSum} {
			a, okA := aiFloat(last[name])
			b, okB := aiFloat(day[name])
			switch {
			case okA && okB:
				last[name] = more(a, b)
			case okB:
				last[name] = b
			}
		}
	}
	slices.Reverse(out)
	return map[string]any{"代號": symbol, "名稱": info["name"], "單位": "價格元、量與買賣超為張；最新的在前；未還原權息；null 是沒有資料", "K線": out}, nil
}

func aiSum(a, b float64) float64 { return a + b }

func aiStockMinutes(c *aiCall) (any, error) {
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	n := c.number("minutes", 30, 1, 60)
	m, err := c.get("/realtime/candles/"+url.PathEscape(symbol), "date", date, "interval", strconv.Itoa(n))
	if err != nil {
		return nil, err
	}
	rows := aiRows(m["items"])
	if date == "" && len(rows) > 0 {
		date = aiString(aiMap(rows[len(rows)-1])["date"])
	}
	out := []any{}
	for _, row := range rows {
		r := aiMap(row)
		if aiString(r["date"]) == date && r["close"] != nil {
			at := aiString(aiMinute(r["start"]))
			out = append(out, map[string]any{"時間": at[max(0, len(at)-5):], "開": r["open"], "高": r["high"], "低": r["low"], "收": r["close"], "成交張": aiLots(r["volume"])})
		}
	}
	if len(out) == 0 {
		return info["name"].(string) + " " + date + " 沒有分鐘資料。", nil
	}
	return map[string]any{"代號": symbol, "名稱": info["name"], "日期": date, "每根分鐘": n, "K線": out}, nil
}

func aiStockChips(c *aiCall) (any, error) {
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	out := map[string]any{"代號": symbol, "名稱": info["name"]}
	c.detail += " " + c.text("view")
	path := "/indicators/" + url.PathEscape(symbol)
	tail := func(v any, n int) []any {
		rows := slices.Clone(aiRows(v))
		slices.Reverse(rows)
		return rows[:min(n, len(rows))]
	}
	switch c.text("view") {
	case "主力分點":
		m, err := c.get(path+"/broker-chips", "period", strconv.Itoa(c.number("period", 5, 1, 30)))
		if err != nil {
			return nil, err
		}
		side := func(v any) []any {
			rows := []any{}
			for _, row := range aiRows(v) {
				r := aiMap(row)
				rows = append(rows, map[string]any{"券商": r["name"], "張數": r["lots"], "均價": aiScale(r["avg_price"], 1, 2)})
			}
			return rows
		}
		out["起"], out["迄"], out["天數"] = m["from"], m["to"], m["period"]
		out["主力買賣超張"], out["集中度%"], out["方向"], out["區間成交張"] = m["net_lots"], aiPercent(m["concentration"]), m["direction"], m["volume_lots"]
		out["買超前15"], out["賣超前15"], out["缺資料的日子"] = side(m["buyers"]), side(m["sellers"]), m["missing_dates"]
	case "大戶持股":
		m, err := c.get(path + "/holders")
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range tail(m["items"], 26) {
			r := aiMap(row)
			rows = append(rows, map[string]any{"日期": r["date"], "400張以上%": aiPercent(r["ratio400"]), "週增減百分點": aiScale(r["change400"], 1, 2), "400張以上人數": r["people400"],
				"1000張以上%": aiPercent(r["ratio1000"]), "千張週增減百分點": aiScale(r["change1000"], 1, 2), "1000張以上人數": r["people1000"], "100張以下%": aiPercent(r["retail_ratio"]), "100張以下人數": r["retail_people"]})
		}
		out["每週"], out["說明"] = rows, m["note"]
	case "各類持股":
		m, err := c.get(path + "/ownership")
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range tail(m["items"], 1) {
			r := aiMap(row)
			out["日期"] = r["date"]
			for _, v := range aiRows(r["categories"]) {
				k := aiMap(v)
				rows = append(rows, map[string]any{"類別": k["name"], "持股張": aiScale(k["balance_lots"], 1, 0), "占股本%": aiPercent(k["ratio"]), "近20日增減張": aiScale(k["change_lots"], 1, 0), "是推估": k["estimated"], "沒有數字的原因": k["balance_reason"]})
			}
		}
		out["持股"], out["說明"] = rows, m["note"]
	case "訊號紀錄":
		m, err := c.get("/signals/" + url.PathEscape(symbol))
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range aiRows(m["items"])[:min(60, len(aiRows(m["items"])))] {
			r := aiMap(row)
			rows = append(rows, map[string]any{"日期": r["date"], "SOP": aiSignalNames[aiString(r["list_signal"])], "短線方向": aiDirectionNames[aiString(r["direction"])], "主力近5日張": aiMap(r["metrics"])["broker_lots_5"]})
		}
		out["每日"] = rows
	case "融資融券":
		m, err := c.get(path + "/margin-ratio")
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range tail(m["items"], 30) {
			r := aiMap(row)
			rows = append(rows, map[string]any{"日期": r["date"], "融資餘額張": r["margin"], "融資占股本%": aiScale(r["margin_ratio"], 1, 3), "融券餘額張": r["short"], "融券占股本%": aiScale(r["short_ratio"], 1, 4)})
		}
		out["每日"], out["說明"] = rows, m["note"]
	}
	return out, nil
}

func aiStockCompany(c *aiCall) (any, error) {
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	m, err := c.get("/instruments/" + url.PathEscape(symbol) + "/company")
	if err != nil {
		return nil, err
	}
	out := map[string]any{"代號": symbol, "名稱": info["name"]}
	if m["applicable"] == false {
		out["說明"] = "這一檔沒有公司財報與估值（例如 ETF）。"
		return out, nil
	}
	view := c.text("view")
	report, profile := aiMap(m["report"]), aiMap(m["profile"])
	earnings := aiMap(report["earnings"])
	c.detail += " " + view
	prices := func(v any) map[string]any {
		p := aiMap(v)
		if len(p) == 0 {
			return nil
		}
		return map[string]any{"偏低": aiScale(p["low"], 1, 1), "中性": aiScale(p["mid"], 1, 1), "偏高": aiScale(p["high"], 1, 1)}
	}
	method := func(v any) map[string]any {
		x := aiMap(v)
		if x["prices"] == nil {
			return map[string]any{"不適用原因": x["reason"]}
		}
		return map[string]any{"換算價格": prices(x["prices"]), "倍數": aiCase(x["multiples"], 4), "目前": aiScale(x["current"], 1, 4), "基礎": aiScale(x["base"], 1, 2), "權重": x["weight"]}
	}
	switch view {
	case "公司資料":
		out["公司"], out["產業鏈"] = aiWithout(profile, "business_at"), m["chains"]
	case "獲利":
		ratio := func(v any, names ...string) map[string]any {
			r, line := aiMap(v), map[string]any{}
			for i := 0; i+1 < len(names); i += 2 {
				line[names[i+1]] = aiPercent(r[names[i]])
			}
			return line
		}
		rates := []string{"gross_margin", "毛利率%", "operating_margin", "營益率%", "net_margin", "淨利率%", "return_on_equity", "股東權益報酬率%"}
		now := ratio(earnings, append(rates, "eps_growth", "每股盈餘年增%", "revenue_growth_3m", "近三月營收年增%", "payout_ratio", "配息率%", "debt_ratio", "負債比%")...)
		now["近四季每股盈餘"], now["截至"], now["重點"] = earnings["eps"], earnings["through"], earnings["notes"]
		quarters, years := []any{}, []any{}
		for _, row := range aiRows(earnings["periods"]) {
			line := ratio(row, append(rates, "growth", "每股盈餘年增%")...)
			line["季末"], line["每股盈餘"] = aiMap(row)["end"], aiMap(row)["eps"]
			quarters = append(quarters, line)
		}
		for _, row := range aiRows(earnings["years"]) {
			y := aiMap(row)
			years = append(years, map[string]any{"年": y["year"], "每股盈餘": aiScale(y["eps"], 1, 2), "現金股利": y["cash_dividend"], "股票股利": y["stock_dividend"], "配息率%": aiPercent(y["payout"]), "整年已公布": y["complete"]})
		}
		slices.Reverse(quarters)
		slices.Reverse(years)
		out["近四季"], out["每季"], out["每年"] = now, quarters, years
	case "月營收":
		rows := []any{}
		for _, row := range aiRows(report["revenue"]) {
			r := aiMap(row)
			rows = append(rows, map[string]any{"月份": r["month"], "營收億元": aiYi(r["revenue"]), "年增%": aiPercent(r["growth"])})
		}
		slices.Reverse(rows)
		out["每月"] = rows[:min(36, len(rows))]
	case "法人預估":
		rows := []any{}
		for _, row := range aiRows(report["surveys"]) {
			r := aiMap(row)
			d := aiMap(r["detail"])
			rows = append(rows, map[string]any{"日期": r["date"], "種類": map[string]string{"target": "目標價", "eps": "每股盈餘"}[aiString(r["kind"])], "分析師人數": r["analysts"], "目標價中位數": r["target"], "最高": d["target_high"], "最低": d["target_low"], "90天前": d["target_prior"], "每股盈餘預估": aiPickRows(d["eps"], "year=年", "median=中位數", "low=最低", "high=最高")})
		}
		slices.SortStableFunc(rows, func(a, b any) int {
			return strings.Compare(aiString(aiMap(b)["日期"]), aiString(aiMap(a)["日期"]))
		})
		out["調查"], out["採用的每股盈餘"] = rows[:min(12, len(rows))], aiForward(report["forward"])
	default:
		out["收盤價"], out["價格日期"], out["特性"] = report["close"], report["price_date"], aiMap(report["character"])["why"]
		out["合理價"], out["目前位置"] = prices(report["range"]), map[string]string{"below": "低於合理區間", "low": "合理區間下半", "high": "合理區間上半", "above": "高於合理區間"}[aiString(report["position"])]
		out["本益比法"], out["股價淨值比法"], out["殖利率法"] = method(report["pe"]), method(report["pb"]), method(report["yield"])
		out["採用的每股盈餘"], out["本站估算誤差%"] = aiForward(report["forward"]), aiPercent(report["trial_error"])
	}
	out["說明"] = aiNotAdvice
	return out, nil
}

func aiCase(v any, digits int) map[string]any {
	p := aiMap(v)
	return map[string]any{"低": aiScale(p["low"], 1, digits), "中": aiScale(p["mid"], 1, digits), "高": aiScale(p["high"], 1, digits)}
}

func aiForward(v any) map[string]any {
	m := aiMap(v)
	return map[string]any{"未來四季每股盈餘": aiScale(m["eps"], 1, 2), "依據": map[string]string{"consensus": "法人預估中位數", "estimate": "本站估算"}[aiString(m["source"])], "法人預估": aiScale(m["consensus"], 1, 2), "調查日": m["date"], "分析師人數": m["analysts"]}
}

func aiStockDataset(c *aiCall) (any, error) {
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	name := c.text("dataset")
	if name == "" {
		all, err := c.get("/datasets")
		if err != nil {
			return nil, err
		}
		have, err := c.get("/instruments/" + url.PathEscape(symbol) + "/datasets")
		if err != nil {
			return nil, err
		}
		stored := map[string]map[string]any{}
		for _, row := range aiRows(have["items"]) {
			r := aiMap(row)
			stored[aiString(r["dataset"])] = r
		}
		rows := []any{}
		for _, row := range aiRows(all["items"]) {
			r := aiMap(row)
			if s := stored[aiString(r["id"])]; s != nil {
				rows = append(rows, map[string]any{"代號": r["id"], "名稱": r["name"], "分類": r["group"], "單位": r["units"], "從": s["from"], "到": s["to"], "筆數": s["rows"]})
			}
		}
		return map[string]any{"股票": symbol + " " + aiString(info["name"]), "有資料的": rows}, nil
	}
	start, err := c.date("start")
	if err != nil {
		return nil, err
	}
	end, err := c.date("end")
	if err != nil {
		return nil, err
	}
	c.detail += " " + name
	m, err := c.get("/stock-data/"+url.PathEscape(symbol)+"/"+url.PathEscape(name), "start", start, "end", end, "page", strconv.Itoa(c.number("page", 1, 1, 10000)), "page_size", "50")
	if err != nil {
		return nil, err
	}
	set := aiMap(m["dataset"])
	labels := map[string]any{}
	for field, v := range aiMap(aiMap(set["display"])["fields"]) {
		if d := aiMap(v); d["label"] != nil {
			labels[field] = strings.TrimSpace(aiString(d["label"]) + " " + aiString(d["unit"]))
		}
	}
	rows := []any{}
	for _, row := range aiRows(m["items"]) {
		r := aiMap(row)
		rows = append(rows, aiWithout(r, "_date", "_fetched_at", "_revision", "_source", "stock_id"))
	}
	return map[string]any{"股票": symbol + " " + aiString(info["name"]), "資料": set["name"], "單位": set["units"], "注意": set["note"], "欄位說明": labels, "內容": rows, "頁": m["page"], "總頁數": m["total_pages"]}, nil
}

func aiLiveQuotes(c *aiCall) (any, error) {
	symbols := c.list("symbols")
	if len(symbols) == 0 || len(symbols) > 50 {
		return nil, aiProblem{"請給 1～50 個股票代號"}
	}
	c.detail = strings.Join(symbols[:min(5, len(symbols))], "、")
	m, err := c.get("/realtime/quotes", "symbols", strings.Join(symbols, ","))
	if err != nil {
		return nil, err
	}
	seen, rows := map[string]bool{}, []any{}
	for _, row := range aiRows(m["items"]) {
		r := aiMap(row)
		seen[aiString(r["symbol"])] = true
		rows = append(rows, map[string]any{"代號": r["symbol"], "名稱": r["name"], "成交價": r["close"], "漲跌": r["change"], "漲跌%": aiScale(r["change_rate"], 1, 2), "開": r["open"], "高": r["high"], "低": r["low"], "成交張": aiLots(r["total_volume"]), "時間": aiMinute(r["source_time"])})
	}
	closed := []any{}
	for _, symbol := range symbols {
		if seen[symbol] || len(closed) >= 20 {
			continue
		}
		list, err := c.get("/instruments", "q", symbol, "page_size", "5", "columns", "none")
		if err != nil {
			return nil, err
		}
		for _, row := range aiRows(list["items"]) {
			if r := aiMap(row); aiString(r["symbol"]) == symbol {
				closed = append(closed, map[string]any{"代號": symbol, "名稱": r["name"], "收盤價": r["close"], "漲跌": r["change"], "成交張": aiLots(r["volume"]), "日期": r["price_date"]})
			}
		}
	}
	return map[string]any{"查詢時間": aiMinute(m["server_time"]), "即時": rows, "沒有即時報價，最近收盤": closed}, nil
}

func aiMarketOverview(c *aiCall) (any, error) {
	out := map[string]any{}
	for _, one := range []struct{ id, name string }{{"IDX:TAIEX", "加權指數"}, {"IDX:TPEX", "櫃買指數"}, {"FUT:TX:NEAR", "臺指期近月"}} {
		m, err := c.get("/market-data/" + url.PathEscape(one.id) + "/quotes")
		if err != nil {
			continue
		}
		change := m["change"]
		if change == nil {
			change = m["change_price"]
		}
		line := map[string]any{"價位": m["close"], "漲跌": change, "漲跌%": m["change_rate"], "開": m["open"], "高": m["high"], "低": m["low"], "時間": aiMinute(m["source_time"]), "狀態": m["status"]}
		if one.id != "FUT:TX:NEAR" {
			line["成交金額億元"] = aiYi(m["total_amount"])
		} else {
			line["成交口數"], line["契約"], line["交易時段"] = m["total_volume"], m["contract"], map[string]string{"day": "日盤", "night": "夜盤"}[aiString(m["session"])]
		}
		out[one.name] = line
	}
	m, err := c.get("/overview")
	if err != nil {
		return nil, err
	}
	stats := aiMap(m["stats"])
	counts := map[string]int{}
	for _, row := range aiRows(m["signals"]) {
		r := aiMap(row)
		n, _ := aiFloat(r["count"])
		if name := aiSignalNames[aiString(r["signal"])]; name != "" {
			counts[name] += int(n)
		}
	}
	out["盤後資料日"], out["有行情檔數"], out["籌碼訊號檔數"] = m["date"], stats["prices_today"], counts
	if r4, err := c.get("/market-data/r4"); err == nil {
		reading := aiMap(r4["reading"])
		answers := aiMap(reading["r4"])
		out["大盤R4判讀"] = map[string]any{"日期": reading["asOf"], "主要判讀": answers["mainReading"], "大回檔": aiMap(answers["crash"])["label"], "破底": aiMap(answers["rebreak"])["label"], "反轉": aiMap(answers["reversal"])["label"],
			"風險分數": aiMap(reading["risk"])["score"], "說明": "風險分數滿分 100，不是機率。"}
	}
	return out, nil
}

func aiMarketHistory(c *aiCall) (any, error) {
	id := map[string]string{"加權指數": "IDX:TAIEX", "櫃買指數": "IDX:TPEX", "臺指期": "FUT:TX:NEAR"}[c.text("market")]
	c.detail = c.text("market")
	m, err := c.get("/market-data/"+url.PathEscape(id)+"/history", "interval", "day")
	if err != nil {
		return nil, err
	}
	rows := aiRows(m["items"])
	rows = rows[max(0, len(rows)-c.number("days", 60, 1, 500)):]
	out := []any{}
	for _, row := range slices.Backward(rows) {
		r := aiMap(row)
		line := map[string]any{"日期": r["trading_date"], "開": r["open"], "高": r["high"], "低": r["low"], "收": r["close"], "漲跌": r["change"]}
		if id == "FUT:TX:NEAR" {
			line["成交口"], line["未平倉口"], line["時段"] = r["volume"], r["open_interest"], r["session"]
		} else {
			line["成交億元"] = aiYi(r["market_amount"])
		}
		out = append(out, line)
	}
	return map[string]any{"市場": c.text("market"), "日線": out}, nil
}

func aiMarketNews(c *aiCall) (any, error) {
	feed := map[string]string{"": "advisor", "投顧": "advisor", "台股": "tw", "國際財經": "world_finance", "國際": "world", "英文": "english"}[c.text("feed")]
	c.detail = c.text("feed")
	m, err := c.get("/news")
	if err != nil {
		return nil, err
	}
	rows := []any{}
	for _, row := range aiRows(aiMap(aiMap(m["feeds"])[feed])["items"]) {
		r := aiMap(row)
		if q := c.text("query"); q != "" && !strings.Contains(aiString(r["title"])+aiString(r["summary"]), q) {
			continue
		}
		rows = append(rows, map[string]any{"時間": aiMinute(r["published_at"]), "標題": r["title"], "來源": r["publisher"], "相關股票": r["stocks"], "連結": r["url"]})
	}
	return map[string]any{"注意": aiOutside, "新聞": rows[:min(30, len(rows))]}, nil
}

func aiMarketCalendar(c *aiCall) (any, error) {
	from, err := c.date("from")
	if err != nil {
		return nil, err
	}
	to, err := c.date("to")
	if err != nil {
		return nil, err
	}
	if from == "" {
		from = store.TaipeiNow().Format(time.DateOnly)
	}
	if to == "" {
		at, _ := time.Parse(time.DateOnly, from)
		to = at.AddDate(0, 0, 60).Format(time.DateOnly)
	}
	m, err := c.get("/market-calendar", "from", from, "to", to)
	if err != nil {
		return nil, err
	}
	c.detail = from + "～" + to
	kinds := map[string]string{"holiday": "國定假日", "new_year": "春節", "settlement": "不交易，只辦交割", "disaster": "天然災害"}
	closed, events := []any{}, []any{}
	unknown := false
	for _, row := range aiRows(m["days"]) {
		d := aiMap(row)
		open, known := d["open"].(bool)
		unknown = unknown || !known
		if kind := kinds[aiString(d["kind"])]; kind != "" && (!open || d["expected"] == true) {
			item := map[string]any{"日期": d["date"], "種類": kind, "名稱": d["name"], "說明": d["note"]}
			if d["expected"] == true {
				item["狀態"] = "預計休市，證交所還沒公告"
			}
			closed = append(closed, item)
		}
		for _, row := range aiRows(d["events"]) {
			e := aiMap(row)
			events = append(events, map[string]any{"日期": d["date"], "事件": e["title"], "股票": strings.TrimSpace(aiString(e["symbol"]) + " " + aiString(e["name"])), "說明": e["note"], "順延自": e["moved_from"]})
		}
	}
	summary := aiMap(m["summary"])
	out := map[string]any{"今天": m["today"], "今天的情形": summary["text"], "休市日": closed, "其他日子": events, "說明": "週末固定不開盤，沒有列出。除權息與法說會只列會員自選股的。", "網頁": c.page("view=calendar")}
	if next := aiMap(summary["next"]); len(next) > 0 {
		out["下一次休市"] = next["text"]
	}
	if unknown {
		out["注意"] = "範圍內有證交所還沒公布休市日的年度"
	}
	return out, nil
}

func aiIndustryFlow(c *aiCall) (any, error) {
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	m, err := c.get("/industry-flow", "unit", "day")
	if err != nil {
		return nil, err
	}
	frames, names := aiRows(m["frames"]), aiRows(m["industries"])
	at := len(frames) - 1
	for i, f := range frames {
		if date != "" && aiString(aiMap(f)["date"]) <= date {
			at = i
		}
	}
	if at < 24 {
		return nil, aiProblem{"這一天沒有資料，或之前的資料不夠比較"}
	}
	day := func(i int) string { return aiString(aiMap(frames[i])["date"]) }
	if industry := c.text("industry"); industry != "" {
		c.detail = industry
		if !slices.ContainsFunc(names, func(v any) bool { return aiString(v) == industry }) {
			list := []string{}
			for _, v := range names {
				list = append(list, aiString(v))
			}
			return nil, aiProblem{"沒有這個產業，可用的是：" + strings.Join(list, "、")}
		}
		s, err := c.get("/industry-flow/stocks", "industry", industry, "from", day(at-4), "to", day(at))
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range aiRows(s["stocks"]) {
			r := aiMap(row)
			million := func(k string) any { return aiScale(r[k], .01, 2) }
			rows = append(rows, map[string]any{"代號": r["symbol"], "名稱": r["name"], "收盤": r["close"], "漲跌%": r["move"], "成交億元": million("amount"), "平常成交億元": million("base"), "外資億元": million("foreign"), "投信億元": million("trust"), "自營億元": million("dealer"), "主力億元": million("broker")})
		}
		sort.SliceStable(rows, func(i, j int) bool {
			d := func(v any) float64 {
				a, _ := aiFloat(aiMap(v)["成交億元"])
				b, _ := aiFloat(aiMap(v)["平常成交億元"])
				return a - b
			}
			return d(rows[i]) > d(rows[j])
		})
		return map[string]any{"產業": industry, "期間": day(at-4) + "～" + day(at), "說明": "5 日合計；依成交比平常多的金額排序；買賣超是用均價估算", "股票": rows[:min(40, len(rows))]}, nil
	}
	c.detail = day(at)
	// The five days together, by the calculation the page and 快速選股 share.
	days, err := industryflow.Places(c.ctx, c.s.S.DB, day(at), day(at))
	if err != nil {
		return nil, err
	}
	places := []industryflow.Place{}
	for _, p := range days[day(at)] {
		places = append(places, p)
	}
	slices.SortFunc(places, func(a, b industryflow.Place) int { return a.ShareRank - b.ShareRank })
	at5 := func(industry string, k int) (float64, bool) {
		i, sum := slices.IndexFunc(names, func(v any) bool { return aiString(v) == industry }), 0.
		for f := at - 4; f <= at; f++ {
			values := aiRows(aiMap(frames[f])["values"])
			if i < 0 || i >= len(values) || k >= len(aiRows(values[i])) {
				continue
			}
			v, ok := aiFloat(aiRows(values[i])[k])
			if !ok && f == at {
				return 0, false
			}
			if k == 1 {
				sum = (1+sum)*(1+v/100) - 1
			} else {
				sum += v
			}
		}
		return sum, true
	}
	rows := []any{}
	for _, p := range places {
		line := map[string]any{"產業": p.Industry, "成交占比變化百分點": aiScale(aiPointer(p.Share), 1, 2), "占比變化名次": p.ShareRank, "法人億元": aiScale(aiPointer(p.Institutions), 1, 1), "主力億元": aiScale(aiPointer(p.Broker), 1, 1)}
		if p.InstRank > 0 {
			line["法人名次"] = p.InstRank
		}
		if p.BrokerRank > 0 {
			line["主力名次"] = p.BrokerRank
		}
		if v, ok := at5(p.Industry, 1); ok {
			line["漲跌%"] = aiScale(v, 100, 2)
		}
		for k, name := range map[int]string{2: "外資億元", 3: "投信億元"} {
			if v, ok := at5(p.Industry, k); ok {
				line[name] = aiScale(v, .01, 1)
			}
		}
		if v, ok := at5(p.Industry, 0); ok {
			line["日均成交億元"] = aiScale(v/5, .01, 1)
		}
		rows = append(rows, line)
	}
	return map[string]any{"期間": day(at-4) + "～" + day(at), "說明": "5 日合計和前 20 日比；成交占比變化是交易往哪裡集中，不是淨流入的現金；買賣超是用均價估算", "產業": rows, "網頁": c.page("view=flow")}, nil
}

func aiPointer(v *float64) any {
	if v == nil {
		return nil
	}
	return *v
}

func aiHeatmap(c *aiCall) (any, error) {
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	c.detail = strings.TrimSpace(date + " " + c.text("industry"))
	m, err := c.get("/realtime/heatmap", "date", date, "industry", c.text("industry"))
	if err != nil {
		return nil, err
	}
	type sum struct{ amount, weight, moved, up, down float64 }
	groups, order, rows := map[string]*sum{}, []string{}, []map[string]any{}
	for _, row := range aiRows(m["items"]) {
		r := aiMap(row)
		rows = append(rows, r)
		name := aiString(r["industry"])
		g := groups[name]
		if g == nil {
			g = &sum{}
			groups[name], order = g, append(order, name)
		}
		amount, _ := aiFloat(r["total_amount"])
		value, _ := aiFloat(r["market_value"])
		if rate, ok := aiFloat(r["change_rate"]); ok {
			g.weight, g.moved = g.weight+value, g.moved+value*rate
			if rate > 0 {
				g.up++
			} else if rate < 0 {
				g.down++
			}
		}
		g.amount += amount
	}
	sort.SliceStable(order, func(i, j int) bool { return groups[order[i]].amount > groups[order[j]].amount })
	industries := []any{}
	for _, name := range order {
		g := groups[name]
		line := map[string]any{"產業": name, "成交億元": aiScale(g.amount, 1e-8, 1), "上漲檔數": g.up, "下跌檔數": g.down}
		if g.weight > 0 {
			line["市值加權漲跌%"] = aiScale(g.moved/g.weight, 1, 2)
		}
		industries = append(industries, line)
	}
	top := func(by string, up bool) []any {
		list := slices.Clone(rows)
		sort.SliceStable(list, func(i, j int) bool {
			a, okA := aiFloat(list[i][by])
			b, okB := aiFloat(list[j][by])
			if okA != okB {
				return okA
			}
			return up && a > b || !up && a < b
		})
		out := []any{}
		for _, r := range list[:min(15, len(list))] {
			out = append(out, map[string]any{"代號": r["symbol"], "名稱": r["name"], "產業": r["industry"], "收盤": r["close"], "漲跌%": r["change_rate"], "成交億元": aiYi(r["total_amount"])})
		}
		return out
	}
	return map[string]any{"日期": m["date"], "可查日期": m["days"], "各產業": industries, "漲最多": top("change_rate", true), "跌最多": top("change_rate", false), "成交最多": top("total_amount", true)}, nil
}

func aiDisposition(c *aiCall) (any, error) {
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	if q := c.text("symbol"); q != "" {
		c.detail = q
		m, err := c.get("/disposition/history", "q", q, "date", date)
		if err != nil {
			return nil, err
		}
		stock := aiMap(m["stock"])
		attention := []any{}
		for _, row := range aiRows(m["attention"]) {
			r := aiMap(row)
			attention = append(attention, map[string]any{"日期": r["date"], "款別": r["clauses"], "計入處置": r["counted"], "內容": r["description"]})
		}
		return map[string]any{"股票": aiString(stock["symbol"]) + " " + aiString(stock["name"]), "注意紀錄": attention, "處置紀錄": m["dispositions"], "統計": m["summary"], "紀錄起": m["records_from"]}, nil
	}
	if c.flag("verification") {
		c.detail = "推論驗證"
		m, err := c.get("/disposition/verification")
		return aiWithout(m, "imports"), err
	}
	m, err := c.get("/disposition", "date", date)
	if err != nil {
		return nil, err
	}
	c.detail = aiString(m["date"])
	active, watch := []any{}, []any{}
	for _, row := range aiRows(m["active"]) {
		r := aiMap(row)
		active = append(active, map[string]any{"代號": r["symbol"], "名稱": r["name"], "市場": aiMarket(r["market"]), "起": r["start"], "迄": r["end"], "剩餘交易日": r["remaining"], "措施": r["measure"], "撮合分鐘": r["match_minutes"], "原因": r["condition"]})
	}
	for _, row := range aiRows(m["watch"]) {
		r := aiMap(row)
		easiest := aiMap(aiMap(r["thresholds"])["easiest"])
		watch = append(watch, map[string]any{"代號": r["symbol"], "名稱": r["name"], "市場": aiMarket(r["market"]), "可能性": r["level"], "目前情形": r["situation"], "最容易達到的價格": easiest["price"], "需漲跌%": easiest["percent"], "最近注意": r["last_attention"]})
	}
	return map[string]any{"資料日": m["date"], "下一個交易日": m["next"], "處置中": active, "隔日可能處置": watch, "各等級過去命中": aiPickRows(m["levels"], "level=等級", "cases=推論次數", "hits=命中次數"), "說明": "推論是依規則計算，不是交易所公告。", "網頁": c.page("view=disposition")}, nil
}

func aiDaytrade(c *aiCall) (any, error) {
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	m, err := c.get("/daytrade", "date", date)
	if err != nil {
		return nil, err
	}
	c.detail = aiString(m["date"])
	side := func(v any) []any {
		rows := []any{}
		for _, row := range aiRows(v) {
			r := aiMap(row)
			rows = append(rows, map[string]any{"代號": r["symbol"], "名稱": r["name"], "市場": aiMarket(r["market"]), "收盤": r["close"], "漲跌%": aiPercent(r["change_rate"]), "成交張": aiScale(r["volume_lots"], 1, 0), "周轉率%": aiPercent(r["turnover"]),
				"三日周轉率%": aiPercent(r["turnover3"]), "布林位階": aiScale(r["boll_position"], 1, 2), "帶寬%": aiPercent(r["bandwidth_lower"]), "月線斜率%": aiPercent(r["ma20_slope"]), "OSC": aiScale(r["osc"], 1, 2), "處置": r["disposition"] != nil})
		}
		return rows
	}
	return map[string]any{"資料日": m["date"], "適用交易日": m["next"], "作多": side(m["long"]), "作空": side(m["short"]), "說明": "參考名單，不是投資建議。布林位階：0 是中軌，±10 是上下軌。", "網頁": c.page("view=daytrade")}, nil
}

const aiConditionHelp = `條件是 JSON。單一比較：{"op":"gte","left":{"field":"foreign_capital5"},"right":{"value":0.02}}；右邊也可以是欄位，例如收盤價站上 20 日均線：{"op":"gt","left":{"field":"close"},"right":{"field":"sma","period":20}}。
op：gt 大於、gte 大於等於、lt 小於、lte 小於等於、eq 等於、neq 不等於、cross_up 向上穿越、cross_down 向下穿越、between 介於（right 是下限，另加 "upper" 上限）。
組合：{"op":"and","children":[…]}、{"op":"or","children":[…]}、{"op":"not","children":[一個]}；連續 5 天成立：{"op":"consecutive","window":5,"children":[一個]}；20 天內至少 3 次：{"op":"count","window":20,"count":3,"children":[一個]}。
欄位可加：period 期數、lag 幾根以前、aggregate（sum、mean、min、max）搭配 window。兩邊單位要相同。單位是「小數比例」時 2% 寫 0.02。`

func aiFindFields(c *aiCall) (any, error) {
	query, group := strings.Fields(strings.ToLower(strings.NewReplacer("，", " ", "、", " ", ",", " ").Replace(c.text("query")))), c.text("group")
	c.detail = strings.TrimSpace(c.text("query") + " " + group)
	if len(query) == 0 && group == "" {
		counts, order := map[string]int{}, []string{}
		for _, f := range research.Fields {
			if !f.Implemented {
				continue
			}
			if counts[f.Group] == 0 {
				order = append(order, f.Group)
			}
			counts[f.Group]++
		}
		rows := []any{}
		for _, g := range order {
			rows = append(rows, map[string]any{"分類": g, "欄位數": counts[g]})
		}
		return map[string]any{"分類": rows, "條件寫法": aiConditionHelp}, nil
	}
	// The fields that have every word; where none has, those with any of them:
	// an AI asks for all it is after at once.
	match := func(f research.Field, all bool) bool {
		text := strings.ToLower(f.ID + " " + f.Name + " " + f.Group)
		has := func(w string) bool { return strings.Contains(text, w) }
		if !f.Implemented || group != "" && f.Group != group {
			return false
		}
		if all {
			return !slices.ContainsFunc(query, func(w string) bool { return !has(w) })
		}
		return slices.ContainsFunc(query, has)
	}
	all := slices.ContainsFunc(research.Fields, func(f research.Field) bool { return match(f, true) })
	rows := []any{}
	for _, f := range research.Fields {
		if !match(f, all) {
			continue
		}
		where := "選股與策略"
		switch {
		case f.Position:
			where = "只能用在策略的停利停損"
		case f.ScreenOnly:
			where = "只能用在選股"
		}
		rows = append(rows, map[string]any{"代號": f.ID, "名稱": f.Name, "單位": f.Unit, "分類": f.Group, "可用在": where, "只有股票有": f.StockOnly})
	}
	if len(rows) == 0 {
		return nil, aiProblem{"找不到這樣的欄位，換一個關鍵字，或不填 query 看有哪些分類"}
	}
	return map[string]any{"找到": len(rows), "欄位": rows[:min(80, len(rows))], "條件寫法": aiConditionHelp}, nil
}
