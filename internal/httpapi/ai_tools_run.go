package httpapi

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"twstock/internal/aiauth"
	"twstock/internal/research"
)

// 建立、修改與執行, 刪除與分享, and the site's own state for an administrator
// to look at. What each may do is decided by the handler it calls.

const (
	// aiScreenings and aiBacktests are how many of a member's may be under way
	// for an AI to start another: one backtest can take hours, and everybody's
	// wait in the same line.
	aiScreenings = 2
	aiBacktests  = 3
)

var aiConditionParam = aiParam{Name: "condition", Type: "object", Text: "條件（JSON），寫法與欄位代號先用 find_fields 查。例如 {\"op\":\"and\",\"children\":[{\"op\":\"gte\",\"left\":{\"field\":\"foreign_capital5\"},\"right\":{\"value\":0.02}}]}"}

var aiScopeParams = []aiParam{
	{Name: "markets", Type: "array", Items: "string", Text: "市場：twse 上市、tpex 上櫃；不填是兩個都要"},
	{Name: "include_etf", Type: "boolean", Text: "包含 ETF，預設否"},
	{Name: "symbols", Type: "array", Items: "string", Text: "只在這些代號裡選；不填是全部"},
	{Name: "watch_only", Type: "boolean", Text: "只在自選股裡選"},
	{Name: "watch_groups", Type: "array", Items: "integer", Text: "只在這些自選群組裡選（群組編號）"},
	{Name: "sort_field", Type: "string", Text: "結果用哪個欄位排序，預設成交金額 amount"},
	{Name: "ascending", Type: "boolean", Text: "由小到大排序，預設由大到小"},
}

const aiStrategyHelp = `策略設定（JSON，只需要寫要改的）：type：intraday 當沖、short 短線、swing 波段；entry 進場條件、exit 出場條件；hold_days 最多持有幾個交易日；stop_loss、take_profit 停損停利（小數，10% 寫 0.1，0 是不設）；initial_cash 本金；allocation 每檔占本金比例；max_positions 最多持有檔數；markets；include_etf；symbols；watch_only；sort 同一天太多檔時的排序 {"field":"amount"}、descending；screen 選股池 {"screener_id":選股範本編號}；sets 多套進出場（最多 5 套，每套 name、entry、exit、hold_days、stop_loss、take_profit、take_profit_if、stop_loss_if、hold_if、add_if）。`

var aiRunTools = []aiTool{
	{Name: "save_screener", Title: "存選股範本", Compact: true, Scope: aiauth.ScopeRun,
		Text:   "建立選股範本；填 id 就是修改原有的（沒填的部分保持原樣）。存好後用 run_screening 執行。",
		Params: append([]aiParam{{Name: "id", Type: "integer", Text: "要修改的範本編號"}, {Name: "name", Type: "string", Text: "名稱，新建時必填"}, aiConditionParam}, aiScopeParams...), Run: aiSaveScreener},
	{Name: "run_screening", Title: "執行選股", Compact: true, Scope: aiauth.ScopeRun,
		Text: "執行快速選股：用範本（screener）或直接給條件（condition）。預設選最近的交易日；days 選最近幾天、start 與 end 選一段期間、intraday 用今天盤中報價。回傳執行編號，再用 screening_result 看結果。",
		Params: append([]aiParam{{Name: "screener", Type: "integer", Text: "選股範本編號"}, aiConditionParam, {Name: "date", Type: "string", Text: "哪一天 YYYY-MM-DD"}, {Name: "days", Type: "integer", Text: "最近幾個交易日：5、10、20、30、60 等"},
			{Name: "start", Type: "string", Text: "期間開始 YYYY-MM-DD"}, {Name: "end", Type: "string", Text: "期間結束 YYYY-MM-DD"}, {Name: "intraday", Type: "boolean", Text: "用今天盤中報價（條件要含盤中價欄位）"},
			{Name: "within", Type: "integer", Text: "只在這次選股（執行編號）符合的股票裡再篩選"}}, aiScopeParams...), Run: aiRunScreening},
	{Name: "run_script_screening", Title: "執行 Pine 選股", Scope: aiauth.ScopeRun,
		Text: "把一份 Pine v6 指標腳本套到很多股票，回傳每檔的數值與警示。之後用 script_result（Pine選股器）看結果。",
		Params: []aiParam{{Name: "script", Type: "integer", Text: "Pine 腳本編號", Required: true}, {Name: "timeframe", Type: "string", Text: "週期，預設 1D", Enum: research.PineScreenTimeframes},
			aiScopeParams[0], aiScopeParams[1], aiScopeParams[2], aiScopeParams[3], aiScopeParams[4]}, Run: aiRunScriptScreening},
	{Name: "auto_screening", Title: "自動選股開關", Scope: aiauth.ScopeRun,
		Text:   "讓一個選股範本每天資料到齊後自動執行並通知，或關掉。",
		Params: []aiParam{{Name: "screener", Type: "integer", Text: "選股範本編號", Required: true}, {Name: "enabled", Type: "boolean", Text: "開或關", Required: true}, aiChannelsParam}, Run: aiAutoScreening},
	{Name: "save_strategy", Title: "存策略", Compact: true, Scope: aiauth.ScopeRun,
		Text: "建立或修改策略草稿；publish 為 true 時同時發布成可以回測的新版本。" + aiStrategyHelp,
		Params: []aiParam{{Name: "id", Type: "integer", Text: "要修改的策略編號"}, {Name: "name", Type: "string", Text: "名稱，新建時必填"}, {Name: "settings", Type: "object", Text: "策略設定，只寫要改的部分"},
			{Name: "publish", Type: "boolean", Text: "存好後發布新版本"}}, Run: aiSaveStrategy},
	{Name: "preview_strategy", Title: "試算策略訊號", Scope: aiauth.ScopeRun,
		Text:   "看一個策略在某檔股票、某一天的進出場條件成不成立，以及用到的數值。不會存檔。",
		Params: []aiParam{{Name: "strategy", Type: "integer", Text: "策略編號", Required: true}, aiStockParam, {Name: "date", Type: "string", Text: "日期 YYYY-MM-DD", Required: true}}, Run: aiPreviewStrategy},
	{Name: "run_backtest", Title: "執行回測", Compact: true, Scope: aiauth.ScopeRun,
		Text: "用策略已發布的版本跑回測，預設最新版本。期間越長越久，五年可能要幾小時。回傳回測編號，之後用 backtest_result 看結果；同一個版本與期間還在跑時不會重複排入。",
		Params: []aiParam{{Name: "strategy", Type: "integer", Text: "策略編號"}, {Name: "version", Type: "integer", Text: "版本編號（不是第幾版），不填用最新的"},
			{Name: "start", Type: "string", Text: "開始日期 YYYY-MM-DD", Required: true}, {Name: "end", Type: "string", Text: "結束日期 YYYY-MM-DD", Required: true}}, Run: aiRunBacktest},
	{Name: "save_rule", Title: "存策略規則", Scope: aiauth.ScopeRun,
		Text: "建立或修改可重複使用的規則：entry 進場：{\"condition\":{…}}；exit 出場：condition 必填，可加 hold_days、take_profit；stop 停損：{\"stop_loss\":0.1} 或 condition；hold 續抱：condition；add 加碼：condition，可加 add_ratio、max_adds。停利與持有天數只能放在 exit。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "要修改的規則編號"}, {Name: "kind", Type: "string", Text: "種類", Required: true, Enum: []string{"entry", "exit", "stop", "hold", "add"}}, {Name: "name", Type: "string", Text: "名稱", Required: true},
			{Name: "rule", Type: "object", Text: "規則內容", Required: true}}, Run: aiSaveRule},
	{Name: "save_combo", Title: "存規則組合", Scope: aiauth.ScopeRun,
		Text: "在策略裡建立或修改一個規則組合；rules 是各種類要用的規則版本編號，一定要有 entry 和 exit，其他可有可無，例如 {\"entry\":3,\"exit\":5}。",
		Params: []aiParam{{Name: "strategy", Type: "integer", Text: "策略編號，新建時必填"}, {Name: "id", Type: "integer", Text: "要修改的組合編號"}, {Name: "name", Type: "string", Text: "名稱", Required: true},
			{Name: "rules", Type: "object", Text: "種類對規則版本編號", Required: true}, {Name: "enabled", Type: "boolean", Text: "啟用，新的預設是，修改時不填就不變"}}, Run: aiSaveCombo},
	{Name: "run_combos", Title: "比較規則組合", Scope: aiauth.ScopeRun,
		Text: "把策略的幾個規則組合一起回測並比較。",
		Params: []aiParam{{Name: "strategy", Type: "integer", Text: "策略編號", Required: true}, {Name: "combos", Type: "array", Items: "integer", Text: "組合編號", Required: true}, {Name: "start", Type: "string", Text: "開始日期 YYYY-MM-DD", Required: true},
			{Name: "end", Type: "string", Text: "結束日期 YYYY-MM-DD", Required: true}}, Run: aiRunCombos},
	{Name: "save_script", Title: "存 Pine 腳本", Scope: aiauth.ScopeRun,
		Text:   "把 Pine Script 存進會員的腳本庫；填 id 就是修改原有的。畫圖要到網站的進階分析看。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "要修改的腳本編號"}, {Name: "name", Type: "string", Text: "名稱，新建時必填"}, {Name: "source", Type: "string", Text: "完整程式碼", Required: true}}, Run: aiSaveScript},
	{Name: "save_script_notice", Title: "存腳本通知", Scope: aiauth.ScopeRun,
		Text: "設定每天收盤後把 Pine 腳本套到股票，畫出指定文字的就通知並寄 Excel。填 id 就是修改原有的（沒填的保持原樣）。",
		Params: append([]aiParam{{Name: "id", Type: "integer", Text: "要修改的通知編號"}, {Name: "name", Type: "string", Text: "名稱，新建時必填"}, {Name: "script", Type: "integer", Text: "Pine 腳本編號，新建時必填"},
			{Name: "texts", Type: "array", Items: "string", Text: "腳本畫出哪些文字才列出；不填是有畫任何文字都列"}, {Name: "enabled", Type: "boolean", Text: "啟用"}}, aiScopeParams[:5]...), Run: aiSaveScriptNotice},
	{Name: "run_script_notice", Title: "執行腳本通知", Scope: aiauth.ScopeRun,
		Text:   "立刻計算一個腳本通知。sample 填 1～50 是試算幾檔；不填是整個範圍，可能要十幾分鐘以上。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "腳本通知編號", Required: true}, {Name: "sample", Type: "integer", Text: "只試算幾檔"}, {Name: "mail", Type: "boolean", Text: "算完寄 Excel 到會員自己的信箱"}}, Run: aiRunScriptNotice},
	{Name: "save_notice", Title: "存盤中通知規則", Scope: aiauth.ScopeRun,
		Text: "設定盤中通知：符合條件的股票就推播。填 id 就是修改原有的（沒填的保持原樣）。",
		Params: append([]aiParam{{Name: "id", Type: "integer", Text: "要修改的規則編號"}, {Name: "name", Type: "string", Text: "名稱，新建時必填"}, aiConditionParam, {Name: "minutes", Type: "integer", Text: "每幾分鐘檢查一次，例如 1、3、5、10、15"},
			{Name: "start_time", Type: "string", Text: "開始時間 HH:MM，預設 09:00"}, {Name: "end_time", Type: "string", Text: "結束時間 HH:MM，預設 13:30"}, {Name: "enabled", Type: "boolean", Text: "啟用，預設否"}, aiChannelsParam}, aiScopeParams...), Run: aiSaveNotice},
	{Name: "save_reminder", Title: "存個股提醒", Scope: aiauth.ScopeRun,
		Text: "記下買進的股票，持有滿幾天或條件成立時提醒。填 id 就是修改原有的。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "要修改的提醒編號"}, {Name: "symbol", Type: "string", Text: "股票代號或名稱，新建時必填"}, {Name: "entry_date", Type: "string", Text: "買進日期 YYYY-MM-DD"}, {Name: "entry_price", Type: "number", Text: "買進價格"},
			{Name: "days", Type: "integer", Text: "持有滿幾個交易日提醒"}, aiConditionParam, {Name: "both", Type: "boolean", Text: "天數和條件要同時成立；預設任一成立"}, {Name: "note", Type: "string", Text: "備註"}, {Name: "enabled", Type: "boolean", Text: "啟用"}}, Run: aiSaveReminder},
	{Name: "watchlist", Title: "整理自選股", Compact: true, Scope: aiauth.ScopeRun,
		Text: "把股票加入或移出自選股、建立或改名群組，或把一次選股的結果整批加入群組。",
		Params: []aiParam{{Name: "action", Type: "string", Text: "要做什麼", Required: true, Enum: []string{"加入", "移出", "建立群組", "群組改名", "加入選股結果"}}, {Name: "symbols", Type: "array", Items: "string", Text: "股票代號"},
			{Name: "group", Type: "integer", Text: "群組編號，不填是預設群組"}, {Name: "name", Type: "string", Text: "群組名稱"}, {Name: "run", Type: "integer", Text: "選股執行編號"}}, Run: aiWatchlist},
	{Name: "copy_shared", Title: "複製會員分享", Scope: aiauth.ScopeRun,
		Text:   "把其他會員分享的範本、策略、腳本，或分享的回測所用的策略，複製一份到自己的帳號。",
		Params: []aiParam{{Name: "kind", Type: "string", Text: "哪一種", Required: true, Enum: []string{"選股範本", "策略", "Pine腳本", "回測的策略"}}, {Name: "id", Type: "integer", Text: "分享的編號", Required: true}}, Run: aiCopyShared},
	{Name: "task_notice", Title: "任務通知開關", Scope: aiauth.ScopeRun,
		Text: "設定哪一種任務完成時要通知。",
		Params: []aiParam{{Name: "task", Type: "string", Text: "哪一種任務", Required: true, Enum: []string{"快速選股", "策略回測", "Pine腳本通知", "處置股推論", "個股提醒", "股市休市", "產業連續流入"}}, {Name: "enabled", Type: "boolean", Text: "完成時通知", Required: true}, aiChannelsParam,
			{Name: "flow_measure", Type: "string", Text: "產業連續流入看什麼，預設維持原本的設定", Enum: []string{"法人", "主力", "外資", "投信", "成交占比"}}, {Name: "flow_days", Type: "integer", Text: "產業連續流入幾天才通知，2 到 20"}}, Run: aiTaskNotice},
	{Name: "cancel_task", Title: "取消執行", Scope: aiauth.ScopeRun,
		Text:   "取消會員自己還在跑的腳本通知，或規則組合的比較。其他任務要到網站處理。",
		Params: []aiParam{{Name: "kind", Type: "string", Text: "哪一種", Required: true, Enum: []string{"腳本通知", "規則組合比較"}}, {Name: "id", Type: "integer", Text: "執行編號或組合比較編號", Required: true}}, Run: aiCancelTask},
}

var aiManageTools = []aiTool{
	{Name: "delete_item", Title: "刪除", Destroys: true, Scope: aiauth.ScopeManage,
		Text:   "刪除會員自己的一個東西，不能復原。刪除前一定要先跟會員確認名稱。",
		Params: []aiParam{{Name: "kind", Type: "string", Text: "哪一種", Required: true, Enum: slices.Sorted(maps.Keys(aiDeletes))}, {Name: "id", Type: "integer", Text: "編號", Required: true}}, Run: aiDeleteItem},
	{Name: "share_item", Title: "分享開關", Destroys: true, Scope: aiauth.ScopeManage,
		Text: "把自己的範本、策略、腳本或回測分享給本站全部會員看，或收回。分享前一定要先跟會員確認。",
		Params: []aiParam{{Name: "kind", Type: "string", Text: "哪一種", Required: true, Enum: []string{"選股範本", "策略", "Pine腳本", "回測", "規則組合比較"}}, {Name: "id", Type: "integer", Text: "編號", Required: true},
			{Name: "shared", Type: "boolean", Text: "true 分享、false 收回", Required: true}}, Run: aiShareItem},
	{Name: "comment_backtest", Title: "回測留言", Destroys: true, Scope: aiauth.ScopeManage,
		Text:   "看一份回測的留言；填 text 會用會員的名字留言，看得到這份回測的人都看得到。",
		Params: []aiParam{{Name: "id", Type: "integer", Text: "回測編號", Required: true}, {Name: "text", Type: "string", Text: "留言內容"}}, Run: aiCommentBacktest},
}

var aiAdminTools = []aiTool{
	{Name: "site_status", Title: "管理狀態", Scope: aiauth.ScopeAdmin,
		Text: "管理員查看全站狀況，只能看：任務＝全站任務進度；資料缺漏＝等待補齊的資料；資料來源＝各來源用量與狀態；排程＝接下來的更新時間；會員＝會員數與角色；AI連線＝全部會員接上的 AI。",
		Params: []aiParam{{Name: "view", Type: "string", Text: "要看哪一種", Required: true, Enum: []string{"任務", "資料缺漏", "資料來源", "排程", "會員", "AI連線"}},
			{Name: "state", Type: "string", Text: "任務只看這個狀態", Enum: []string{"執行中", "排隊中", "等待中", "已完成", "有錯誤"}}, {Name: "page", Type: "integer", Text: "第幾頁"}}, Run: aiSiteStatus},
}

var aiChannelsParam = aiParam{Name: "channels", Type: "array", Items: "string", Text: "送到哪些方式：browser 瀏覽器、telegram、discord；不填用會員已設定好的"}

// object is an argument that is JSON of its own; some models send it as text.
func (c *aiCall) object(name string) (map[string]any, error) {
	switch v := c.args[name].(type) {
	case nil:
		return nil, nil
	case map[string]any:
		return v, nil
	case string:
		out := map[string]any{}
		d := json.NewDecoder(strings.NewReader(v))
		d.UseNumber()
		if d.Decode(&out) == nil {
			return out, nil
		}
	}
	return nil, aiProblem{"參數 " + name + " 必須是 JSON 物件"}
}

func (c *aiCall) numbers(name string) ([]int64, error) {
	out := []int64{}
	for _, v := range c.list(name) {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return nil, aiProblem{"參數 " + name + " 必須是編號"}
		}
		out = append(out, n)
	}
	return out, nil
}

func (c *aiCall) given(name string) bool { _, ok := c.args[name]; return ok }

func (c *aiCall) id(name string) int { return c.number(name, 0, 0, 1<<31-1) }

// scope puts the stocks a tool was told to look among into a definition.
func (c *aiCall) scope(d map[string]any) error {
	if v := c.list("markets"); len(v) > 0 {
		d["markets"] = v
	} else if d["markets"] == nil {
		d["markets"] = []string{"twse", "tpex"}
	}
	if c.given("symbols") {
		d["symbols"] = c.list("symbols")
	} else if d["symbols"] == nil {
		d["symbols"] = []string{}
	}
	for _, name := range []string{"include_etf", "watch_only"} {
		if c.given(name) {
			d[name] = c.flag(name)
		}
	}
	if c.given("watch_groups") {
		groups, err := c.numbers("watch_groups")
		if err != nil {
			return err
		}
		if len(groups) > 0 {
			d["watch_group_ids"], d["watch_only"] = groups, true
		}
	}
	return nil
}

// screen is a 快速選股 definition from the arguments, on what is there already.
func (c *aiCall) screen(d map[string]any) (map[string]any, error) {
	if d == nil {
		d = map[string]any{"descending": true, "sort": map[string]any{"field": "amount"}}
	}
	condition, err := c.object("condition")
	if err != nil {
		return nil, err
	}
	if condition != nil {
		// The page edits a group; one comparison alone becomes a group of one.
		if op := aiString(condition["op"]); op != "and" && op != "or" {
			condition = map[string]any{"op": "and", "children": []any{condition}}
		}
		d["condition"] = condition
	}
	if d["condition"] == nil {
		return nil, aiProblem{"缺少 condition（選股條件）"}
	}
	if err := aiCheckFields(d["condition"]); err != nil {
		return nil, err
	}
	if f := c.text("sort_field"); f != "" {
		d["sort"] = map[string]any{"field": f}
	}
	if c.given("ascending") {
		d["descending"] = !c.flag("ascending")
	}
	return d, c.scope(d)
}

// aiCheckFields names a field that does not exist: the pages offer only those
// that do, and so say only that something is wrong.
func aiCheckFields(v any) error {
	unknown := []string{}
	var walk func(any)
	walk = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			if name := aiString(v["field"]); name != "" {
				if f, ok := research.FieldByID(name); !ok || !f.Implemented {
					unknown = append(unknown, name)
				}
			}
			for _, x := range v {
				walk(x)
			}
		case []any:
			for _, x := range v {
				walk(x)
			}
		}
	}
	walk(v)
	if len(unknown) > 0 {
		slices.Sort(unknown)
		return aiProblem{"沒有這些欄位：" + strings.Join(slices.Compact(unknown), "、") + "。請先用 find_fields 查代號"}
	}
	return nil
}

func aiSaveScreener(c *aiCall) (any, error) {
	id, name := c.id("id"), c.text("name")
	var kept map[string]any
	if id > 0 {
		m, err := c.get("/screeners/" + strconv.Itoa(id))
		if err != nil {
			return nil, err
		}
		kept = aiMap(m["definition"])
		if name == "" {
			name = aiString(m["name"])
		}
	}
	if name == "" {
		return nil, aiProblem{"缺少 name（範本名稱）"}
	}
	c.detail = name
	d, err := c.screen(kept)
	if err != nil {
		return nil, err
	}
	body := map[string]any{"name": name, "definition": d}
	if id > 0 {
		_, err = c.send(http.MethodPut, "/screeners/"+strconv.Itoa(id), body)
	} else {
		var m map[string]any
		if m, err = c.send(http.MethodPost, "/screeners", body); err == nil {
			id, _ = strconv.Atoi(aiID(m["id"]))
		}
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"已儲存": name, "範本編號": id, "下一步": "用 run_screening 執行"}, nil
}

// aiUnderWay counts the member's jobs of a kind that have not ended. Called
// with aiQueue held, so that two calls at once cannot both take the last place.
func (c *aiCall) underWay(kind string, most int, name string) error {
	var n int
	if err := c.s.S.DB.QueryRow(c.ctx, `SELECT count(*) FROM jobs WHERE kind=$1 AND created_by=$2 AND state IN ('queued','running','waiting','paused')`, kind, c.caller.Member.ID).Scan(&n); err != nil {
		return err
	}
	if n >= most {
		return aiProblem{fmt.Sprintf("已經有 %d 個%s在排隊或執行，請等完成再試（用 task_status 查進度）", n, name)}
	}
	return nil
}

func aiRunScreening(c *aiCall) (any, error) {
	name := ""
	var d map[string]any
	if id := c.id("screener"); id > 0 {
		m, err := c.get("/screeners/" + strconv.Itoa(id))
		if err != nil {
			return nil, err
		}
		d, name = aiMap(m["definition"]), aiString(m["name"])
	} else if c.args["condition"] == nil && c.id("within") == 0 {
		return nil, aiProblem{"請給 screener（選股範本編號）或 condition（條件）"}
	}
	d, err := c.screen(d)
	if err != nil {
		return nil, err
	}
	c.detail = strings.TrimSpace(name)
	body := map[string]any{"definition": d, "name": name}
	date, err := c.date("date")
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
	switch {
	case c.flag("intraday"):
		body["intraday"] = true
	case start != "" || end != "":
		if start == "" || end == "" {
			return nil, aiProblem{"期間要同時給 start 和 end"}
		}
		body["start"], body["end"] = start, end
	case c.id("days") > 1:
		body["recent"] = c.id("days")
	default:
		body["date"] = date
	}
	if within := c.id("within"); within > 0 {
		body["parent_run_id"] = within
	}
	late, first, last := []any{}, start, end
	if ready, err := c.send(http.MethodPost, "/screening-check", body); err == nil {
		late = aiRows(ready["items"])
		if start == "" {
			first, last = aiString(ready["start"]), aiString(ready["end"])
		}
	} else if known, ok := err.(aiProblem); ok {
		return nil, known
	}
	c.s.aiQueue.Lock()
	defer c.s.aiQueue.Unlock()
	same, err := c.sameScreening(d, body, first, last)
	if err != nil {
		return nil, err
	}
	if same > 0 {
		return map[string]any{"執行編號": same, "說明": "同樣的選股還在執行，沒有重複排入。用 screening_result 看結果"}, nil
	}
	if err := c.underWay("screening", aiScreenings, "選股"); err != nil {
		return nil, err
	}
	m, err := c.send(http.MethodPost, "/screening-runs", body)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"執行編號": m["id"], "任務編號": m["job_id"], "下一步": "用 screening_result 加上執行編號看結果，通常一兩分鐘內完成", "網頁": c.page("screen_run=" + aiID(m["id"]))}
	c.detail = strings.TrimSpace(c.detail + " #" + aiID(m["id"]))
	if len(late) > 0 {
		names := []string{}
		for _, row := range late {
			names = append(names, aiString(aiMap(row)["name"]))
		}
		out["注意"] = "這些資料還沒到齊，用到它們的股票會列為資料不足：" + strings.Join(names, "、")
	}
	return out, nil
}

// sameScreening is a run of the same conditions on the same days under way.
func (c *aiCall) sameScreening(d, body map[string]any, first, last string) (int64, error) {
	if last == "" {
		return 0, nil
	}
	raw, err := json.Marshal(d)
	if err != nil {
		return 0, err
	}
	def := research.ScreenDefinition{HornLookback: research.DefaultScreen().HornLookback}
	if json.Unmarshal(raw, &def) != nil {
		return 0, nil
	}
	wanted, _ := json.Marshal(def)
	var id int64
	err = c.s.S.DB.QueryRow(c.ctx, `SELECT COALESCE(max(s.id),0) FROM screening_runs s JOIN jobs j ON j.id=s.job_id WHERE s.user_id=$1 AND j.state IN ('queued','running','waiting') AND s.definition=$2::jsonb
		AND s.intraday=$3 AND COALESCE(s.parent_run_id,0)=$4 AND CASE WHEN $5 THEN s.range_start=$6::date AND s.range_end=$7::date ELSE s.range_start IS NULL AND s.date=$7::date END AND s.created_at>now()-interval '1 hour'`,
		c.caller.Member.ID, wanted, body["intraday"] == true, int64(c.id("within")), body["start"] != nil || body["recent"] != nil, first, last).Scan(&id)
	return id, err
}

func aiRunScriptScreening(c *aiCall) (any, error) {
	timeframe := c.text("timeframe")
	if timeframe == "" {
		timeframe = "1D"
	}
	d := map[string]any{"pine": map[string]any{"script_id": c.id("script"), "timeframe": timeframe, "bars": 500, "inputs": map[string]any{}}, "condition": research.DefaultScreen().Condition, "sort": map[string]any{"field": "amount"}, "descending": true}
	if err := c.scope(d); err != nil {
		return nil, err
	}
	c.detail = "腳本 #" + strconv.Itoa(c.id("script"))
	c.s.aiQueue.Lock()
	defer c.s.aiQueue.Unlock()
	if err := c.underWay("screening", aiScreenings, "選股"); err != nil {
		return nil, err
	}
	m, err := c.send(http.MethodPost, "/screening-runs", map[string]any{"definition": d})
	if err != nil {
		return nil, err
	}
	return map[string]any{"執行編號": m["id"], "任務編號": m["job_id"], "下一步": "用 script_result（source 選 Pine選股器）看結果"}, nil
}

func aiAutoScreening(c *aiCall) (any, error) {
	path := "/screeners/" + strconv.Itoa(c.id("screener")) + "/auto"
	now, err := c.get(path)
	if err != nil {
		return nil, err
	}
	c.detail = "範本 #" + strconv.Itoa(c.id("screener"))
	body := map[string]any{"enabled": c.flag("enabled"), "channels": now["channels"]}
	if c.given("channels") {
		body["channels"] = c.list("channels")
	}
	m, err := c.send(http.MethodPut, path, body)
	if err != nil {
		return nil, err
	}
	return map[string]any{"啟用": m["enabled"], "送到": m["channels"], "等這些資料到齊": aiPickRows(m["sources"], "name=資料", "usual=平常時間"), "不能執行的原因": m["problem"]}, nil
}

func aiSaveStrategy(c *aiCall) (any, error) {
	id, name := c.id("id"), c.text("name")
	settings, err := c.object("settings")
	if err != nil {
		return nil, err
	}
	d := map[string]any{}
	if id > 0 {
		m, err := c.get("/strategies")
		if err != nil {
			return nil, err
		}
		one, err := aiItemByID(aiRows(m["items"]), id)
		if err != nil {
			return nil, err
		}
		d = aiMap(one["draft"])
		if name == "" {
			name = aiString(one["name"])
		}
	} else {
		raw, _ := json.Marshal(research.DefaultDefinition())
		if err := json.Unmarshal(raw, &d); err != nil {
			return nil, err
		}
		d["symbols"] = []string{}
		if settings["entry"] == nil && settings["sets"] == nil {
			return nil, aiProblem{"新策略的 settings 至少要有 entry（進場條件）和 exit（出場條件）"}
		}
	}
	if name == "" {
		return nil, aiProblem{"缺少 name（策略名稱）"}
	}
	c.detail = name
	if err := aiCheckFields(settings); err != nil {
		return nil, err
	}
	for k, v := range settings {
		if _, known := aiStrategyKeys[k]; !known {
			return nil, aiProblem{"沒有這個設定：" + k + "。可用的是：" + strings.Join(slices.Sorted(maps.Keys(aiStrategyKeys)), "、")}
		}
		if v == nil {
			delete(d, k)
			continue
		}
		d[k] = v
	}
	if sets := aiRows(d["sets"]); settings["sets"] == nil && len(sets) > 0 {
		// What a set says goes before the strategy's own, so it has to say the
		// same: entry and exit always, the others where it has one.
		for _, k := range []string{"entry", "exit", "hold_days", "stop_loss", "take_profit"} {
			held := slices.ContainsFunc(sets, func(v any) bool { return aiMap(v)[k] != nil })
			switch {
			case settings[k] == nil || !held:
			case len(sets) > 1:
				return nil, aiProblem{"這個策略有好幾套進出場，各有自己的 " + k + "，請改用 settings.sets 一次寫全部"}
			default:
				aiMap(sets[0])[k] = settings[k]
			}
		}
	}
	if screen := aiMap(d["screen"]); screen != nil && settings["screen"] != nil {
		m, err := c.get("/screeners/" + aiID(screen["screener_id"]))
		if err != nil {
			return nil, err
		}
		screen["name"] = m["name"]
	}
	body := map[string]any{"name": name, "definition": d}
	var saved map[string]any
	if id > 0 {
		saved, err = c.send(http.MethodPut, "/strategies/"+strconv.Itoa(id), body)
	} else {
		saved, err = c.send(http.MethodPost, "/strategies", body)
	}
	if err != nil {
		return nil, err
	}
	out := map[string]any{"已儲存": name, "策略編號": saved["id"], "下一步": "用 save_strategy 加 publish=true 發布，再用 run_backtest 回測"}
	if c.flag("publish") {
		v, err := c.send(http.MethodPost, "/strategies/"+aiID(saved["id"])+"/versions", nil)
		if err != nil {
			return nil, aiProblem{"草稿已儲存（策略編號 " + aiID(saved["id"]) + "），但還不能發布：" + aiReason(err)}
		}
		out["版本"], out["版本編號"], out["下一步"] = v["version"], v["id"], "用 run_backtest 回測"
	}
	return out, nil
}

func aiReason(err error) string {
	if known, ok := err.(aiProblem); ok {
		return known.message
	}
	return "暫時無法完成，請稍後再試"
}

// aiStrategyKeys are the settings of a strategy an AI may write.
var aiStrategyKeys = map[string]bool{"type": true, "interval": true, "symbols": true, "markets": true, "include_etf": true, "entry": true, "exit": true, "sort": true, "descending": true, "initial_cash": true,
	"max_positions": true, "allocation": true, "hold_days": true, "stop_loss": true, "take_profit": true, "commission": true, "minimum_fee": true, "slippage": true, "participation": true, "last_entry": true, "flatten": true,
	"pool_size": true, "sets": true, "screen": true, "watch_only": true, "watch_group_ids": true, "horn_lookback": true}

func aiPreviewStrategy(c *aiCall) (any, error) {
	m, err := c.get("/strategies")
	if err != nil {
		return nil, err
	}
	one, err := aiItemByID(aiRows(m["items"]), c.id("strategy"))
	if err != nil {
		return nil, err
	}
	symbol, info, err := c.stock()
	if err != nil {
		return nil, err
	}
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	d := aiMap(one["draft"])
	out, err := c.send(http.MethodPost, "/strategies/preview", map[string]any{"definition": d, "symbol": symbol, "date": date})
	if err != nil {
		return nil, err
	}
	values, used := aiMap(out["values"]), map[string]any{}
	for field := range aiFieldNames(d) {
		used[field] = values[field]
	}
	return map[string]any{"策略": one["name"], "股票": symbol + " " + aiString(info["name"]), "日期": out["date"], "進場": aiKept{aiExplained(out["entry"])}, "出場": aiKept{aiExplained(out["exit"])}, "用到的數值": used, "欄位說明": aiFieldNames(d), "選股池": out["pool"]}, nil
}

func aiRunBacktest(c *aiCall) (any, error) {
	start, err := c.date("start")
	if err != nil {
		return nil, err
	}
	end, err := c.date("end")
	if err != nil {
		return nil, err
	}
	version := int64(c.id("version"))
	if version == 0 {
		if c.id("strategy") == 0 {
			return nil, aiProblem{"請給 strategy（策略編號）或 version（版本編號）"}
		}
		m, err := c.get("/strategies/" + strconv.Itoa(c.id("strategy")) + "/versions")
		if err != nil {
			return nil, err
		}
		// run_combos publishes a version for each combination: not the strategy's own.
		rows := slices.DeleteFunc(aiRows(m["items"]), func(v any) bool { return aiMap(aiMap(v)["definition"])["combo"] != nil })
		if len(rows) == 0 {
			return nil, aiProblem{"這個策略還沒有發布過版本，請先用 save_strategy 加 publish=true"}
		}
		version, _ = strconv.ParseInt(aiID(aiMap(rows[0])["id"]), 10, 64)
	}
	body := map[string]any{"version_id": version, "start": start, "end": end, "fill_missing": false}
	c.detail = "版本 #" + strconv.FormatInt(version, 10) + " " + start + "～" + end
	ready, err := c.send(http.MethodPost, "/backtests/preflight", body)
	if err != nil {
		return nil, err
	}
	if blocking := aiRows(ready["blocking"]); len(blocking) > 0 {
		return nil, aiProblem{"現在還不能回測：" + aiCompactJSON(blocking)}
	}
	c.s.aiQueue.Lock()
	defer c.s.aiQueue.Unlock()
	var same int64
	if err := c.s.S.DB.QueryRow(c.ctx, `SELECT COALESCE(max(b.id),0) FROM backtests b JOIN jobs j ON j.id=b.job_id WHERE b.user_id=$1 AND b.version_id=$2 AND b.start_date=$3::date AND b.end_date=$4::date AND j.state IN ('queued','running','waiting','paused')`,
		c.caller.Member.ID, version, start, end).Scan(&same); err != nil {
		return nil, err
	}
	if same > 0 {
		return map[string]any{"回測編號": same, "說明": "同樣的回測還在執行，沒有重複排入。用 backtest_result 看進度"}, nil
	}
	if err := c.underWay("backtest", aiBacktests, "回測"); err != nil {
		return nil, err
	}
	m, err := c.send(http.MethodPost, "/backtests", body)
	if err != nil {
		return nil, err
	}
	c.detail = "#" + aiID(m["id"]) + " " + c.detail
	out := map[string]any{"回測編號": m["id"], "任務編號": m["job_id"], "下一步": "用 backtest_result 加上回測編號看進度與結果；長期間可能要幾小時，不用一直查"}
	if gaps := aiGaps(ready["missing"]); len(gaps) > 0 {
		out["缺少的資料"], out["下一步"] = gaps, "資料不齊，這次回測會停在「需要處理」，不會有成績。"+aiGapHelp
	}
	return out, nil
}

func aiSaveRule(c *aiCall) (any, error) {
	rule, err := c.object("rule")
	if err != nil {
		return nil, err
	}
	if err := aiCheckFields(rule); err != nil {
		return nil, err
	}
	c.detail = c.text("name")
	body, id := map[string]any{"kind": c.text("kind"), "name": c.text("name"), "rule": rule}, c.id("id")
	method, path := http.MethodPost, "/strategy-rules"
	if id > 0 {
		method, path = http.MethodPut, path+"/"+strconv.Itoa(id)
	}
	m, err := c.send(method, path, body)
	if err != nil {
		return nil, err
	}
	return map[string]any{"規則編號": m["id"], "版本": m["version"], "規則版本編號": m["version_id"], "下一步": "用 save_combo 把規則版本編號組成組合"}, nil
}

func aiSaveCombo(c *aiCall) (any, error) {
	rules, err := c.object("rules")
	if err != nil {
		return nil, err
	}
	c.detail = c.text("name")
	// One that is not said to be on or off stays as it is; a new one is on.
	combo := map[string]any{"name": c.text("name"), "rules": rules}
	if c.given("enabled") {
		combo["enabled"] = c.flag("enabled")
	}
	if id := c.id("id"); id > 0 {
		_, err := c.send(http.MethodPut, "/strategy-combos/"+strconv.Itoa(id), combo)
		return map[string]any{"組合編號": id}, err
	}
	if c.id("strategy") == 0 {
		return nil, aiProblem{"新的組合要給 strategy（策略編號）"}
	}
	m, err := c.send(http.MethodPost, "/strategies/"+strconv.Itoa(c.id("strategy"))+"/combos", map[string]any{"combos": []any{combo}})
	if err != nil {
		return nil, err
	}
	return map[string]any{"組合編號": m["ids"], "下一步": "用 run_combos 回測比較"}, nil
}

func aiRunCombos(c *aiCall) (any, error) {
	combos, err := c.numbers("combos")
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
	c.detail = "策略 #" + strconv.Itoa(c.id("strategy"))
	c.s.aiQueue.Lock()
	defer c.s.aiQueue.Unlock()
	if err := c.underWay("backtest", aiBacktests, "回測"); err != nil {
		return nil, err
	}
	m, err := c.send(http.MethodPost, "/strategies/"+strconv.Itoa(c.id("strategy"))+"/combo-backtests", map[string]any{"combos": combos, "start": start, "end": end, "fill_missing": false})
	if err != nil {
		return nil, err
	}
	return map[string]any{"組合比較編號": m["id"], "下一步": "用 backtest_result 加上 batch（組合比較編號）看每一組的成績；一組接一組跑，不用一直查"}, nil
}

func aiSaveScript(c *aiCall) (any, error) {
	id, name := c.id("id"), c.text("name")
	source, _ := c.args["source"].(string)
	body, method, path := map[string]any{"source": source}, http.MethodPost, "/pine-scripts"
	if id > 0 {
		m, err := c.get(path + "/" + strconv.Itoa(id))
		if err != nil {
			return nil, err
		}
		if name == "" {
			name = aiString(m["name"])
		}
		method, path = http.MethodPut, path+"/"+strconv.Itoa(id)
		body["revision"], body["import_path"] = m["revision"], m["import_path"]
	}
	if name == "" {
		return nil, aiProblem{"缺少 name（腳本名稱）"}
	}
	c.detail, body["name"] = name, name
	m, err := c.send(method, path, body)
	if err != nil {
		return nil, err
	}
	return map[string]any{"腳本編號": m["id"], "名稱": m["name"], "版本": m["revision"], "說明": "只存檔，還沒有編譯。畫圖請到網站的進階分析；也可以用 run_script_screening 套到很多股票"}, nil
}

func aiSaveScriptNotice(c *aiCall) (any, error) {
	id := c.id("id")
	body := map[string]any{"bars": 500, "trigger_mode": "prices", "send_empty": true, "notify_all": true, "markers": []string{}, "enabled": false, "universe": map[string]any{}}
	if id > 0 {
		m, err := c.get("/pine-notify/rules/" + strconv.Itoa(id))
		if err != nil {
			return nil, err
		}
		if rule := aiMap(m["rule"]); rule != nil {
			m = rule
		}
		for _, k := range []string{"name", "script_id", "source", "bars", "universe", "markers", "notify_all", "trigger_mode", "send_empty", "enabled"} {
			if m[k] != nil {
				body[k] = m[k]
			}
		}
	}
	if v := c.text("name"); v != "" {
		body["name"] = v
	}
	c.detail = aiString(body["name"])
	if script := c.id("script"); script > 0 {
		m, err := c.get("/pine-scripts/" + strconv.Itoa(script))
		if err != nil {
			return nil, err
		}
		body["script_id"], body["source"] = script, m["source"]
	}
	if body["name"] == nil || body["source"] == nil {
		return nil, aiProblem{"新的腳本通知要給 name 和 script（腳本編號）"}
	}
	if c.given("texts") {
		body["markers"] = c.list("texts")
		body["notify_all"] = len(c.list("texts")) == 0
	}
	if c.given("enabled") {
		body["enabled"] = c.flag("enabled")
	}
	universe := aiMap(body["universe"])
	if err := c.scope(universe); err != nil {
		return nil, err
	}
	body["universe"] = universe
	method, path := http.MethodPost, "/pine-notify/rules"
	if id > 0 {
		method, path = http.MethodPut, path+"/"+strconv.Itoa(id)
	}
	m, err := c.send(method, path, body)
	if err != nil {
		return nil, err
	}
	if rule := aiMap(m["rule"]); rule != nil {
		m = rule
	}
	return map[string]any{"腳本通知編號": m["id"], "名稱": m["name"], "啟用": m["enabled"], "下一步": "用 run_script_notice 加 sample 先試算幾檔"}, nil
}

func aiRunScriptNotice(c *aiCall) (any, error) {
	c.detail = "腳本通知 #" + strconv.Itoa(c.id("id"))
	m, err := c.send(http.MethodPost, "/pine-notify/rules/"+strconv.Itoa(c.id("id"))+"/runs", map[string]any{"sample": c.number("sample", 0, 0, 50), "mail": c.flag("mail")})
	if err != nil {
		return nil, err
	}
	return map[string]any{"執行編號": m["id"], "交易日": m["date"], "下一步": "用 script_result（source 選 腳本通知）看結果"}, nil
}

func aiSaveNotice(c *aiCall) (any, error) {
	id := c.id("id")
	all, err := c.get("/notify/rules")
	if err != nil {
		return nil, err
	}
	defaults := aiMap(all["defaults"])
	body := map[string]any{"enabled": false, "interval_minutes": defaults["interval_minutes"], "start_time": defaults["start_time"], "end_time": defaults["end_time"], "title_template": defaults["title_template"], "body_template": defaults["body_template"]}
	var kept map[string]any
	if id > 0 {
		one, err := aiItemByID(aiRows(all["items"]), id)
		if err != nil {
			return nil, err
		}
		for _, k := range []string{"name", "enabled", "interval_minutes", "start_time", "end_time", "title_template", "body_template", "channels"} {
			body[k] = one[k]
		}
		kept = aiMap(one["definition"])
	}
	for from, to := range map[string]string{"name": "name", "start_time": "start_time", "end_time": "end_time"} {
		if v := c.text(from); v != "" {
			body[to] = v
		}
	}
	c.detail = aiString(body["name"])
	if body["name"] == nil {
		return nil, aiProblem{"缺少 name（規則名稱）"}
	}
	if n := c.id("minutes"); n > 0 {
		body["interval_minutes"] = n
	}
	if c.given("enabled") {
		body["enabled"] = c.flag("enabled")
	}
	if c.given("channels") {
		body["channels"] = c.list("channels")
	} else if body["channels"] == nil {
		// As the page starts a new one: the ways the member has set up.
		tasks, err := c.get("/notify/tasks")
		if err != nil {
			return nil, err
		}
		body["channels"] = aiMap(aiMap(tasks["tasks"])["screening"])["channels"]
	}
	if body["definition"], err = c.screen(kept); err != nil {
		return nil, err
	}
	method, path := http.MethodPost, "/notify/rules"
	if id > 0 {
		method, path = http.MethodPut, path+"/"+strconv.Itoa(id)
	}
	m, err := c.send(method, path, body)
	if err != nil {
		return nil, err
	}
	return map[string]any{"規則編號": m["id"], "名稱": m["name"], "啟用": m["enabled"], "送到": m["channels"]}, nil
}

func aiSaveReminder(c *aiCall) (any, error) {
	id := c.id("id")
	body, rule := map[string]any{}, map[string]any{}
	if id > 0 {
		m, err := c.get("/position-reminders")
		if err != nil {
			return nil, err
		}
		one, err := aiItemByID(aiRows(m["items"]), id)
		if err != nil {
			return nil, err
		}
		body["note"], body["enabled"] = one["note"], one["enabled"]
		if v := aiMap(one["rule"]); v != nil {
			rule = v
		}
		c.detail = aiString(one["symbol"]) + " " + aiString(one["name"])
	} else {
		if c.text("symbol") == "" {
			return nil, aiProblem{"缺少 symbol（股票）"}
		}
		symbol, _, err := c.stock()
		if err != nil {
			return nil, err
		}
		date, err := c.date("entry_date")
		if err != nil {
			return nil, err
		}
		price, err := strconv.ParseFloat(c.text("entry_price"), 64)
		if err != nil || date == "" {
			return nil, aiProblem{"新的提醒要給 entry_date（買進日期）和 entry_price（買進價格）"}
		}
		body["symbol"], body["entry_date"], body["entry_price"] = symbol, date, price
	}
	if n := c.id("days"); n > 0 {
		rule["days"] = n
	}
	condition, err := c.object("condition")
	if err != nil {
		return nil, err
	}
	if condition != nil {
		if err := aiCheckFields(condition); err != nil {
			return nil, err
		}
		rule["condition"] = condition
	}
	if rule["days"] != nil && rule["condition"] != nil && (c.given("both") || aiString(rule["op"]) == "") {
		rule["op"] = "or"
		if c.flag("both") {
			rule["op"] = "and"
		}
	}
	body["rule"] = rule
	if c.given("note") {
		body["note"] = c.text("note")
	}
	if c.given("enabled") {
		body["enabled"] = c.flag("enabled")
	}
	method, path := http.MethodPost, "/position-reminders"
	if id > 0 {
		method, path = http.MethodPut, path+"/"+strconv.Itoa(id)
	}
	m, err := c.send(method, path, body)
	if err != nil {
		return nil, err
	}
	return map[string]any{"提醒編號": m["id"], "已儲存": c.detail}, nil
}

func aiWatchlist(c *aiCall) (any, error) {
	action, symbols, group := c.text("action"), c.list("symbols"), c.id("group")
	c.detail = action + " " + strings.Join(symbols[:min(5, len(symbols))], "、")
	switch action {
	case "建立群組":
		m, err := c.send(http.MethodPost, "/watchlist-groups", map[string]any{"name": c.text("name"), "position": 0})
		if err != nil {
			return nil, err
		}
		group, _ = strconv.Atoi(aiID(m["id"]))
		if len(symbols) == 0 {
			return map[string]any{"群組編號": group, "名稱": c.text("name")}, nil
		}
	case "群組改名":
		m, err := c.get("/watchlist-groups")
		if err != nil {
			return nil, err
		}
		one, err := aiItemByID(aiRows(m["items"]), group)
		if err != nil {
			return nil, err
		}
		if _, err := c.send(http.MethodPut, "/watchlist-groups/"+strconv.Itoa(group), map[string]any{"name": c.text("name"), "position": one["position"]}); err != nil {
			return nil, err
		}
		return map[string]any{"群組編號": group, "名稱": c.text("name")}, nil
	case "加入選股結果":
		body := map[string]any{"scope": "range"}
		if group > 0 {
			body["group_ids"] = []int{group}
		} else if name := c.text("name"); name != "" {
			body["new_group"] = name
		} else {
			return nil, aiProblem{"請給 group（群組編號）或 name（新群組名稱）"}
		}
		run, err := c.get("/screening-runs/" + strconv.Itoa(c.id("run")))
		if err != nil {
			return nil, err
		}
		if run["range_start"] == nil {
			body["scope"], body["date"] = "day", run["selected_date"]
		}
		c.detail = action + " #" + strconv.Itoa(c.id("run"))
		return c.send(http.MethodPost, "/screening-runs/"+strconv.Itoa(c.id("run"))+"/watchlist", body)
	}
	if len(symbols) == 0 || len(symbols) > 100 {
		return nil, aiProblem{"請給 1～100 個股票代號（symbols）"}
	}
	groups, err := c.get("/watchlist-groups")
	if err != nil {
		return nil, err
	}
	in := map[string][]int64{}
	def := int64(0)
	for _, row := range aiRows(groups["items"]) {
		r := aiMap(row)
		id, _ := strconv.ParseInt(aiID(r["id"]), 10, 64)
		if r["is_default"] == true {
			def = id
		}
		for _, v := range aiRows(r["symbols"]) {
			in[aiString(v)] = append(in[aiString(v)], id)
		}
	}
	target := int64(group)
	if target == 0 {
		target = def
	}
	done, problems := []string{}, map[string]string{}
	for _, symbol := range symbols {
		symbol = strings.ToUpper(symbol)
		path := "/watchlist-groups/members/" + url.PathEscape(symbol)
		var err error
		switch {
		case action == "移出" && group == 0:
			_, err = c.send(http.MethodDelete, "/watchlists/"+url.PathEscape(symbol), nil)
		case action == "移出":
			left := slices.DeleteFunc(slices.Clone(in[symbol]), func(v int64) bool { return v == target })
			if len(left) == 0 {
				_, err = c.send(http.MethodDelete, "/watchlists/"+url.PathEscape(symbol), nil)
			} else {
				_, err = c.send(http.MethodPut, path, map[string]any{"group_ids": left})
			}
		case slices.Contains(in[symbol], target):
		default:
			_, err = c.send(http.MethodPut, path, map[string]any{"group_ids": append(slices.Clone(in[symbol]), target)})
		}
		if err != nil {
			problems[symbol] = aiReason(err)
			continue
		}
		done = append(done, symbol)
	}
	return map[string]any{"完成": done, "沒有完成": problems, "群組編號": target}, nil
}

func aiCopyShared(c *aiCall) (any, error) {
	id := strconv.Itoa(c.id("id"))
	c.detail = c.text("kind") + " #" + id
	path := map[string]string{"選股範本": "/shared/screeners/" + id + "/copy", "策略": "/shared/strategies/" + id + "/copy", "Pine腳本": "/shared/pine-scripts/" + id + "/copy", "回測的策略": "/backtests/" + id + "/copy-strategy"}[c.text("kind")]
	m, err := c.send(http.MethodPost, path, nil)
	if err != nil {
		return nil, err
	}
	return map[string]any{"已複製成": m["name"], "編號": m["id"]}, nil
}

func aiTaskNotice(c *aiCall) (any, error) {
	kind := map[string]string{"快速選股": "screening", "策略回測": "backtest", "Pine腳本通知": "pine_notify", "處置股推論": "disposition", "個股提醒": "reminder", "股市休市": "closure", "產業連續流入": "industry_flow"}[c.text("task")]
	c.detail = c.text("task")
	all, err := c.get("/notify/tasks")
	if err != nil {
		return nil, err
	}
	now := aiMap(aiMap(all["tasks"])[kind])
	now["end"] = c.flag("enabled")
	if !c.flag("enabled") {
		now["start"] = false
	}
	if c.given("channels") {
		now["channels"] = c.list("channels")
	}
	if kind == "industry_flow" {
		if c.given("flow_measure") {
			now["flow_measure"] = map[string]string{"法人": "inst", "主力": "broker", "外資": "foreign", "投信": "trust", "成交占比": "share"}[c.text("flow_measure")]
		}
		if c.given("flow_days") {
			now["flow_days"] = c.id("flow_days")
		}
	}
	m, err := c.send(http.MethodPut, "/notify/tasks/"+kind, now)
	if err != nil {
		return nil, err
	}
	return map[string]any{"任務": c.text("task"), "完成時通知": m["end"], "送到": m["channels"]}, nil
}

func aiCancelTask(c *aiCall) (any, error) {
	id := strconv.Itoa(c.id("id"))
	c.detail = c.text("kind") + " #" + id
	var err error
	if c.text("kind") == "腳本通知" {
		_, err = c.send(http.MethodPost, "/pine-notify/runs/"+id+"/cancel", nil)
	} else {
		_, err = c.send(http.MethodDelete, "/backtest-batches/"+id, nil)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"已取消": c.detail}, nil
}

var aiDeletes = map[string]string{"選股範本": "/screeners/", "策略": "/strategies/", "Pine腳本": "/pine-scripts/", "自選群組": "/watchlist-groups/", "通知規則": "/notify/rules/", "腳本通知": "/pine-notify/rules/", "個股提醒": "/position-reminders/",
	"策略規則": "/strategy-rules/", "規則組合": "/strategy-combos/", "回測留言": "/backtest-comments/"}

func aiDeleteItem(c *aiCall) (any, error) {
	id := strconv.Itoa(c.id("id"))
	c.detail = c.text("kind") + " #" + id
	if _, err := c.send(http.MethodDelete, aiDeletes[c.text("kind")]+id, nil); err != nil {
		return nil, err
	}
	return map[string]any{"已刪除": c.detail}, nil
}

func aiShareItem(c *aiCall) (any, error) {
	id := strconv.Itoa(c.id("id"))
	c.detail = map[bool]string{true: "分享 ", false: "收回 "}[c.flag("shared")] + c.text("kind") + " #" + id
	path := map[string]string{"選股範本": "/screeners/", "策略": "/strategies/", "Pine腳本": "/pine-scripts/", "回測": "/backtests/", "規則組合比較": "/backtest-batches/"}[c.text("kind")]
	if _, err := c.send(http.MethodPut, path+id+"/sharing", map[string]any{"shared": c.flag("shared")}); err != nil {
		return nil, err
	}
	return map[string]any{"完成": c.detail}, nil
}

func aiCommentBacktest(c *aiCall) (any, error) {
	path := "/backtests/" + strconv.Itoa(c.id("id")) + "/comments"
	c.detail = "回測 #" + strconv.Itoa(c.id("id"))
	if text := c.text("text"); text != "" {
		m, err := c.send(http.MethodPost, path, map[string]any{"body": text})
		if err != nil {
			return nil, err
		}
		return map[string]any{"已留言": m["body"], "留言編號": m["id"]}, nil
	}
	m, err := c.get(path)
	if err != nil {
		return nil, err
	}
	return map[string]any{"注意": aiOutside, "留言": aiPickRows(m["items"], "id=編號", "author=會員", "body=內容", "created_at=時間")}, nil
}

func aiSiteStatus(c *aiCall) (any, error) {
	if !c.caller.Admin {
		return nil, aiProblem{"只有管理員可以查看"}
	}
	// The one tool that reads as an administrator, and it only reads.
	who := c.caller.Member
	who.Role = "admin"
	get := func(path string, pairs ...string) (map[string]any, error) {
		q := url.Values{}
		for i := 0; i+1 < len(pairs); i += 2 {
			if pairs[i+1] != "" {
				q.Set(pairs[i], pairs[i+1])
			}
		}
		return aiObject(c.callAs(who, http.MethodGet, path, q, nil))
	}
	page := strconv.Itoa(c.number("page", 1, 1, 100000))
	c.detail = c.text("view")
	switch c.text("view") {
	case "任務":
		state := map[string]string{"執行中": "running", "排隊中": "queued", "等待中": "waiting", "已完成": "completed", "有錯誤": "errors"}[c.text("state")]
		m, err := get("/jobs", "page", page, "page_size", "30", "state", state)
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range aiRows(m["items"]) {
			r := aiMap(row)
			rows = append(rows, map[string]any{"任務編號": r["id"], "種類": r["kind"], "狀態": aiJobState(r["state"]), "會員": r["creator"], "進度": aiID(r["done"]) + "／" + aiID(r["total"]), "失敗": r["failed"], "訊息": r["message"], "更新": aiMinute(r["updated_at"])})
		}
		return map[string]any{"任務": rows, "總數": m["total"], "總頁數": m["total_pages"]}, nil
	case "資料缺漏":
		m, err := get("/quality/issues", "page", page, "page_size", "50")
		if err != nil {
			return nil, err
		}
		return map[string]any{"日期": m["date"], "摘要": aiPickRows(m["summary"], "category=類別", "count=檔數"), "股票": aiPickRows(m["items"], "symbol=代號", "name=名稱", "category=類別", "reason=原因"), "總數": m["total"]}, nil
	case "資料來源":
		m, err := get("/providers")
		if err != nil {
			return nil, err
		}
		return map[string]any{"來源": aiPickRows(m["items"], "id=來源", "configured=已設定", "enabled=啟用", "requests_per_hour=每小時上限", "used=本小時已用", "last_test=最近測試", "official=官方")}, nil
	case "排程":
		m, err := get("/jobs/schedules")
		if err != nil {
			return nil, err
		}
		return map[string]any{"統計": m["counts"], "排程": m["items"]}, nil
	case "會員":
		m, err := get("/admin/users")
		if err != nil {
			return nil, err
		}
		return map[string]any{"會員": aiPickRows(m["items"], "id=編號", "display_name=名稱", "role=角色", "status=狀態", "created_at=加入")}, nil
	}
	m, err := get("/admin/ai/connections", "page", page)
	if err != nil {
		return nil, err
	}
	rows := []any{}
	for _, row := range aiRows(m["items"]) {
		r := aiMap(row)
		for _, x := range aiRows(r["connections"]) {
			k := aiMap(x)
			rows = append(rows, map[string]any{"會員": r["display_name"], "名稱": k["name"], "狀態": aiConnectionStates[aiString(k["state"])], "權限": k["scopes"], "最近使用": aiMinute(k["last_used_at"]), "接上": aiMinute(k["created_at"])})
		}
	}
	return map[string]any{"統計": m["totals"], "連線": rows}, nil
}

var aiConnectionStates = map[string]string{"ok": "使用中", "waiting": "還沒用過", "idle": "超過 30 天沒用", "expiring": "快到期", "expired": "已過期", "changed": "帳號有變更，要重新接上", "closed": "目前沒有開放", "revoked": "已中斷"}
