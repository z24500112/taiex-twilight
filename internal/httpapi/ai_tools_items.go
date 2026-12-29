package httpapi

import (
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// 查詢 of what a member made and ran: templates, strategies, scripts,
// screenings, backtests and their progress.

// aiPrivate are fields of an answer an AI has no use for and should not see:
// where mail goes to.
func aiPrivate(m map[string]any) map[string]any {
	return aiWithout(m, "email", "mailed_to", "mail_error", "user_id", "created_by", "hint", "target", "fingerprint")
}

func aiItemByID(rows []any, id int) (map[string]any, error) {
	for _, row := range rows {
		if m := aiMap(row); aiID(m["id"]) == strconv.Itoa(id) {
			return m, nil
		}
	}
	return nil, aiProblem{fmt.Sprintf("找不到編號 %d，不填 id 可以列出全部", id)}
}

func aiMyItems(c *aiCall) (any, error) {
	kind, id := c.text("kind"), c.number("id", 0, 0, 1<<31-1)
	c.detail = kind
	if id > 0 {
		c.detail += " #" + strconv.Itoa(id)
	}
	list := func(path string) ([]any, error) {
		m, err := c.get(path)
		return aiRows(m["items"]), err
	}
	switch kind {
	case "選股範本":
		if id > 0 {
			m, err := c.get("/screeners/" + strconv.Itoa(id))
			if err != nil {
				return nil, err
			}
			return map[string]any{"編號": m["id"], "名稱": m["name"], "內容": aiPlain(m["definition"]), "欄位說明": aiFieldNames(m["definition"]), "已分享": m["shared_at"] != nil, "自動選股": m["auto"]}, nil
		}
		rows, err := list("/screeners")
		out := []any{}
		for _, row := range rows {
			r := aiMap(row)
			out = append(out, map[string]any{"編號": r["id"], "名稱": r["name"], "更新": aiDay(r["updated_at"]), "已分享": r["shared_at"] != nil, "自動選股": r["auto"]})
		}
		return map[string]any{"選股範本": out}, err
	case "策略":
		rows, err := list("/strategies")
		if err != nil {
			return nil, err
		}
		if id > 0 {
			m, err := aiItemByID(rows, id)
			if err != nil {
				return nil, err
			}
			versions, err := list("/strategies/" + strconv.Itoa(id) + "/versions")
			if err != nil {
				return nil, err
			}
			published := []any{}
			for _, row := range versions {
				r := aiMap(row)
				line := map[string]any{"版本": r["version"], "版本編號": r["id"], "發布": aiMinute(r["created_at"])}
				if combo := aiMap(aiMap(r["definition"])["combo"]); combo != nil {
					line["規則組合"] = combo["name"]
				}
				published = append(published, line)
			}
			return map[string]any{"編號": m["id"], "名稱": m["name"], "草稿": aiPlain(m["draft"]), "欄位說明": aiFieldNames(m["draft"]), "已發布的版本": published, "說明": "回測要用「版本編號」。已發布的版本不會再變。"}, nil
		}
		out := []any{}
		for _, row := range rows {
			r := aiMap(row)
			out = append(out, map[string]any{"編號": r["id"], "名稱": r["name"], "類型": aiStrategyTypes[aiString(aiMap(r["draft"])["type"])], "更新": aiDay(r["updated_at"]), "已分享": r["shared_at"] != nil})
		}
		return map[string]any{"策略": out}, nil
	case "Pine腳本":
		if id > 0 {
			m, err := c.get("/pine-scripts/" + strconv.Itoa(id))
			if err != nil {
				return nil, err
			}
			return map[string]any{"編號": m["id"], "名稱": m["name"], "版本": m["revision"], "程式碼": m["source"]}, nil
		}
		rows, err := list("/pine-scripts")
		out := []any{}
		for _, row := range rows {
			r := aiMap(row)
			out = append(out, map[string]any{"編號": r["id"], "名稱": r["name"], "更新": aiDay(r["updated_at"]), "已分享": r["shared_at"] != nil})
		}
		return map[string]any{"Pine腳本": out}, err
	case "自選股":
		groups, err := list("/watchlist-groups")
		if err != nil {
			return nil, err
		}
		stocks, err := list("/watchlists")
		if err != nil {
			return nil, err
		}
		names := map[string]string{}
		for _, row := range stocks {
			r := aiMap(row)
			names[aiString(r["symbol"])] = aiString(r["name"])
		}
		out := []any{}
		for _, row := range groups {
			r := aiMap(row)
			if id > 0 && aiID(r["id"]) != strconv.Itoa(id) {
				continue
			}
			members := []string{}
			for _, v := range aiRows(r["symbols"]) {
				members = append(members, aiString(v)+" "+names[aiString(v)])
			}
			out = append(out, map[string]any{"群組編號": r["id"], "名稱": r["name"], "檔數": len(members), "股票": members})
		}
		return map[string]any{"全部檔數": len(stocks), "群組": out}, nil
	case "個股提醒":
		m, err := c.get("/position-reminders")
		if err != nil {
			return nil, err
		}
		return map[string]any{"提醒": m["items"], "已觸發": m["hits"], "未查看": m["unseen"]}, nil
	case "通知規則":
		rows, err := list("/notify/rules")
		if err != nil {
			return nil, err
		}
		if id > 0 {
			m, err := aiItemByID(rows, id)
			if err != nil {
				return nil, err
			}
			out := aiPick(m, "id=編號", "name=名稱", "enabled=啟用", "start_time=開始", "end_time=結束", "interval_minutes=每幾分鐘", "channels=送到", "title_template=標題", "body_template=內文", "today_hits=今天通知檔數")
			out["條件"], out["欄位說明"] = aiPlain(m["definition"]), aiFieldNames(m["definition"])
			return out, nil
		}
		return map[string]any{"通知規則": aiPickRows(rows, "id=編號", "name=名稱", "enabled=啟用", "start_time=開始", "end_time=結束", "interval_minutes=每幾分鐘", "channels=送到", "today_hits=今天通知檔數")}, nil
	case "腳本通知":
		rows, err := list("/pine-notify/rules")
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, row := range rows {
			r := aiMap(row)
			if id > 0 && aiID(r["id"]) != strconv.Itoa(id) {
				continue
			}
			line := aiPick(r, "id=編號", "name=名稱", "enabled=啟用", "script_id=腳本編號", "trigger_mode=觸發方式", "markers=關鍵文字", "bars=K棒數")
			line["範圍"] = r["universe"]
			line["最近執行"] = aiPick(aiMap(r["last_run"]), "id=執行編號", "trading_date=交易日", "state=狀態", "hits=符合檔數", "total=總檔數", "errors=錯誤檔數")
			out = append(out, line)
		}
		return map[string]any{"腳本通知": out}, nil
	case "規則組合":
		rows, err := list("/strategy-rules")
		if err != nil {
			return nil, err
		}
		if id > 0 {
			m, err := c.get("/strategies/" + strconv.Itoa(id) + "/combos")
			if err != nil {
				return nil, err
			}
			return map[string]any{"策略編號": id, "組合": aiPlain(m["items"]), "跑過的比較": m["batches"]}, nil
		}
		out := []any{}
		for _, row := range rows {
			r := aiMap(row)
			line := aiPick(r, "id=規則編號", "version_id=規則版本編號", "kind=種類", "name=名稱", "used=被幾個組合使用")
			line["內容"] = aiPlain(r["rule"])
			out = append(out, line)
		}
		return map[string]any{"規則": out, "說明": "id 填策略編號可以看那個策略的組合。種類：entry 進場、exit 出場、stop 停損、hold 續抱、add 加碼。"}, nil
	case "任務通知":
		m, err := c.get("/notify/tasks")
		if err != nil {
			return nil, err
		}
		return map[string]any{"任務完成通知": m["tasks"], "說明": "end 完成時通知、start 開始時通知；channels 是送到哪些方式。綁定裝置要到網站設定。"}, nil
	case "通知紀錄":
		rows, err := list("/notify/deliveries")
		if err != nil {
			return nil, err
		}
		if id > 0 {
			m, err := c.get("/notify/deliveries/" + strconv.Itoa(id))
			if err != nil {
				return nil, err
			}
			return aiPick(m, "id=編號", "created_at=時間", "rule_name=規則", "title=標題", "body=內容", "symbols=股票", "sent=成功", "failed=失敗"), nil
		}
		out := []any{}
		for _, row := range rows[:min(50, len(rows))] {
			r := aiMap(row)
			out = append(out, map[string]any{"編號": r["id"], "時間": aiMinute(r["created_at"]), "標題": r["title"], "檔數": r["count"], "成功": r["sent"], "失敗": r["failed"], "已讀": r["read_at"] != nil})
		}
		return map[string]any{"通知紀錄": out}, nil
	}
	return nil, aiProblem{"沒有這一種"}
}

var aiStrategyTypes = map[string]string{"intraday": "當沖", "short": "短線", "swing": "波段"}

func aiSharedItems(c *aiCall) (any, error) {
	kind, id := c.text("kind"), c.number("id", 0, 0, 1<<31-1)
	c.detail = kind
	path := map[string]string{"選股範本": "/shared/screeners", "策略": "/shared/strategies", "Pine腳本": "/shared/pine-scripts", "回測": "/shared/backtests"}[kind]
	m, err := c.get(path)
	if err != nil {
		return nil, err
	}
	rows := aiRows(m["items"])
	if id == 0 {
		out := []any{}
		for _, row := range rows {
			r := aiMap(row)
			line := aiPick(r, "id=編號", "name=名稱", "owner=分享者", "start=起", "end=迄")
			line["分享日"] = aiDay(r["shared_at"])
			out = append(out, line)
		}
		return map[string]any{"注意": aiOutside, "分享": out}, nil
	}
	if kind == "回測" {
		return nil, aiProblem{"請用 backtest_result 加上這個編號查看"}
	}
	if kind == "Pine腳本" {
		m, err := c.get(path + "/" + strconv.Itoa(id))
		if err != nil {
			return nil, err
		}
		return map[string]any{"注意": aiOutside, "編號": m["id"], "名稱": m["name"], "分享者": m["owner"], "程式碼": m["source"]}, nil
	}
	one, err := aiItemByID(rows, id)
	if err != nil {
		return nil, err
	}
	content := one["definition"]
	if kind == "策略" {
		content = one["draft"]
	}
	return map[string]any{"注意": aiOutside, "編號": one["id"], "名稱": one["name"], "分享者": one["owner"], "內容": aiPlain(content), "欄位說明": aiFieldNames(content)}, nil
}

var aiJobStates = map[string]string{"queued": "排隊中", "running": "執行中", "waiting": "等待中", "paused": "已暫停", "completed": "已完成", "completed_with_errors": "完成但有錯誤", "failed": "失敗", "cancelled": "已取消", "needs_input": "需要處理"}

func aiJobState(v any) string {
	if name := aiJobStates[aiString(v)]; name != "" {
		return name
	}
	return aiString(v)
}

func aiEnded(state any) bool {
	return !slices.Contains([]string{"queued", "running", "waiting", "paused"}, aiString(state))
}

// aiWaitFor asks again every two seconds until it has ended, for as long as
// a call may take: the way in cuts one off after a hundred seconds.
func (c *aiCall) waitFor(ask func() (map[string]any, any, error)) (map[string]any, error) {
	until := time.Now().Add(45 * time.Second)
	for {
		m, state, err := ask()
		if err != nil || aiEnded(state) || time.Now().After(until) {
			return m, err
		}
		select {
		case <-c.ctx.Done():
			return m, c.ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

func aiScreeningResult(c *aiCall) (any, error) {
	id := c.number("id", 0, 0, 1<<31-1)
	if id == 0 {
		m, err := c.get("/screening-runs", "page", strconv.Itoa(c.number("page", 1, 1, 1000)), "page_size", "20")
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, row := range aiRows(m["items"]) {
			r := aiMap(row)
			line := map[string]any{"編號": r["id"], "名稱": r["name"], "狀態": aiJobState(r["state"]), "執行": aiMinute(r["created_at"]), "日期": r["date"], "符合檔數": r["matched"]}
			if r["range_start"] != nil {
				line["日期"], line["符合檔數"] = aiString(r["range_start"])+"～"+aiString(r["range_end"]), r["matched_symbols"]
			}
			out = append(out, line)
		}
		return map[string]any{"選股紀錄": out, "總數": m["total"]}, nil
	}
	path := "/screening-runs/" + strconv.Itoa(id)
	date, err := c.date("date")
	if err != nil {
		return nil, err
	}
	c.detail = "#" + strconv.Itoa(id)
	run, err := c.waitFor(func() (map[string]any, any, error) {
		m, err := c.get(path, "date", date)
		return m, m["state"], err
	})
	if err != nil {
		return nil, err
	}
	c.detail += " " + aiString(run["name"])
	head := map[string]any{"編號": run["id"], "名稱": run["name"], "狀態": aiJobState(run["state"]), "日期": run["selected_date"], "盤中": run["intraday"], "網頁": c.page("screen_run=" + strconv.Itoa(id))}
	if !aiEnded(run["state"]) {
		head["進度"], head["說明"] = fmt.Sprintf("%s／%s", aiID(run["done"]), aiID(run["total"])), "還在執行，稍後再查一次"
		return head, nil
	}
	if symbol := c.text("symbol"); symbol != "" {
		m, err := c.get(path+"/results/"+url.PathEscape(symbol), "date", date)
		if err != nil {
			return nil, err
		}
		values := []any{}
		for _, row := range aiRows(m["operands"]) {
			r := aiMap(row)
			values = append(values, map[string]any{"欄位": aiMap(r["operand"])["field"], "數值": r["value"], "單位": r["unit"]})
		}
		head["股票"], head["結果"], head["用到的數值"], head["判斷過程"], head["缺少的資料"] = aiString(m["symbol"])+" "+aiString(m["name"]), aiMatchNames[aiString(m["status"])], values, aiKept{aiExplained(m["explanation"])}, m["missing"]
		head["欄位說明"] = aiFieldNames(run["definition"])
		return head, nil
	}
	counts := map[string]any{}
	for _, row := range aiRows(run["counts"]) {
		r := aiMap(row)
		counts[aiMatchNames[aiString(r["status"])]] = r["count"]
	}
	head["檔數"] = counts
	if days := aiRows(run["days"]); len(days) > 1 {
		each := []any{}
		for _, row := range days {
			r := aiMap(row)
			each = append(each, map[string]any{"日期": r["date"], "符合": r["matched"], "資料不足": r["unknown"]})
		}
		head["每天"], head["整段符合過的檔數"] = each, run["matched_symbols"]
	}
	status := map[string]string{"": "matched", "符合": "matched", "不符合": "unmatched", "資料不足": "unknown"}[c.text("status")]
	m, err := c.get(path+"/results", "date", date, "status", status, "page", strconv.Itoa(c.number("page", 1, 1, 10000)), "page_size", "50")
	if err != nil {
		return nil, err
	}
	rows := []any{}
	for _, row := range aiRows(m["items"]) {
		r := aiMap(row)
		line := map[string]any{"代號": r["symbol"], "名稱": r["name"], "市場": aiMarket(r["market"]), "收盤": r["close"], "漲跌%": aiPercent(r["change_rate"]), "成交億元": aiYi(r["amount"]), "排序值": aiScale(r["sort_value"], 1, 4)}
		for _, x := range aiRows(r["operands"]) {
			o := aiMap(x)
			if field := aiString(aiMap(o["operand"])["field"]); field != "" && line[field] == nil {
				line[field] = aiScale(o["value"], 1, 5)
			}
		}
		if missing := aiRows(r["missing"]); len(missing) > 0 {
			line["缺少的資料"] = missing
		}
		rows = append(rows, line)
	}
	head["股票"], head["頁"], head["總頁數"], head["欄位說明"] = rows, m["page"], m["total_pages"], aiFieldNames(run["definition"])
	return head, nil
}

var aiMatchNames = map[string]string{"matched": "符合", "unmatched": "不符合", "unknown": "資料不足"}

// aiExplained keeps of an explanation what was compared and how it came out.
func aiExplained(v any) any {
	m := aiMap(v)
	if m == nil {
		return nil
	}
	out := map[string]any{"運算": m["op"], "成立": m["result"]}
	for from, to := range map[string]string{"left": "左邊", "right": "右邊", "reason": "原因", "lines": "腳本文字", "found": "找到"} {
		if m[from] != nil && m[from] != "" {
			out[to] = m[from]
		}
	}
	if children := aiRows(m["children"]); len(children) > 0 {
		list := make([]any, len(children))
		for i := range children {
			list[i] = aiExplained(children[i])
		}
		out["子條件"] = list
	}
	return out
}

// aiComboResults are the combinations of one comparison beside each other.
func aiComboResults(c *aiCall, id int) (any, error) {
	c.detail = "組合比較 #" + strconv.Itoa(id)
	run, err := c.waitFor(func() (map[string]any, any, error) {
		m, err := c.get("/backtest-batches/" + strconv.Itoa(id))
		if m["completed"] == true || m["cancelled"] == true {
			return m, "completed", err
		}
		return m, "running", err
	})
	if err != nil {
		return nil, err
	}
	c.detail += " " + aiString(run["name"])
	rows := []any{}
	for _, row := range aiRows(run["items"]) {
		r := aiMap(row)
		rules := []string{}
		for _, x := range aiRows(aiMap(r["combo"])["rules"]) {
			rules = append(rules, aiString(aiMap(x)["name"]))
		}
		line := map[string]any{"組合": r["name"], "規則": strings.Join(rules, "、"), "狀態": "還沒開始"}
		if r["run"] != nil {
			line["回測編號"], line["狀態"] = r["run"], aiJobState(r["state"])
		}
		for k, v := range aiPerformance(aiMap(r["performance"]), true) {
			line[k] = v
		}
		rows = append(rows, line)
	}
	out := map[string]any{"組合比較編號": id, "策略": run["name"], "期間": aiString(run["start"]) + "～" + aiString(run["end"]), "完成": run["completed"], "已跑完": run["ended"], "共": run["total"], "組合": rows,
		"說明": "用回測編號可以再看某一組的細節。這是回測研究，不是個人化的投資建議，本站也不是持牌的投資顧問。"}
	if run["mine"] == false {
		out["分享者"], out["注意"] = run["owner"], aiOutside
	}
	return out, nil
}

func aiBacktestResult(c *aiCall) (any, error) {
	if batch := c.number("batch", 0, 0, 1<<31-1); batch > 0 {
		return aiComboResults(c, batch)
	}
	id := c.number("id", 0, 0, 1<<31-1)
	if id == 0 {
		m, err := c.get("/backtests", "page", strconv.Itoa(c.number("page", 1, 1, 1000)))
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, row := range aiRows(m["items"]) {
			r := aiMap(row)
			line := map[string]any{"編號": r["id"], "策略": r["name"], "版本": r["version"], "狀態": aiJobState(r["state"]), "期間": aiString(r["start"]) + "～" + aiString(r["end"]), "執行": aiMinute(r["created_at"])}
			if r["batch"] != nil {
				line = map[string]any{"組合比較編號": r["batch"], "策略": r["name"], "期間": aiString(r["start"]) + "～" + aiString(r["end"]), "完成": r["completed"], "共": r["total"]}
			}
			for k, v := range aiPerformance(aiMap(aiMap(r["result"])["performance"]), false) {
				line[k] = v
			}
			out = append(out, line)
		}
		return map[string]any{"回測": out, "總頁數": m["total_pages"]}, nil
	}
	path := "/backtests/" + strconv.Itoa(id)
	c.detail = "#" + strconv.Itoa(id)
	view := c.text("view")
	run, err := c.waitFor(func() (map[string]any, any, error) {
		m, err := c.get(path)
		return m, m["state"], err
	})
	if err != nil {
		return nil, err
	}
	c.detail += " " + aiString(run["name"]) + " " + view
	head := map[string]any{"編號": run["id"], "策略": run["name"], "版本": run["version"], "狀態": aiJobState(run["state"]), "期間": aiString(run["start_date"]) + "～" + aiString(run["end_date"])}
	if run["mine"] == false {
		head["分享者"], head["注意"] = run["owner"], aiOutside
	}
	if !aiEnded(run["state"]) {
		head["進度"], head["說明"] = run["message"], "還在執行；長期間的回測可能要幾小時，稍後再查"
		return head, nil
	}
	if view == "策略內容" {
		head["內容"], head["欄位說明"] = aiPlain(run["definition"]), aiFieldNames(run["definition"])
		return head, nil
	}
	if run["result"] == nil {
		head["說明"] = run["message"]
		if gaps := aiGaps(aiMap(run["preflight"])["missing"]); len(gaps) > 0 {
			head["缺少的資料"], head["怎麼補"] = gaps, aiGapHelp
		}
		return head, nil
	}
	page := strconv.Itoa(c.number("page", 1, 1, 10000))
	switch view {
	case "交易":
		m, err := c.get(path+"/trades", "symbol", c.text("symbol"), "page", page, "page_size", "100")
		if err != nil {
			return nil, err
		}
		rows := []any{}
		for _, row := range aiRows(m["items"]) {
			r := aiMap(row)
			rows = append(rows, map[string]any{"日期": r["key"], "訊號日": r["signal"], "代號": r["symbol"], "買賣": map[string]string{"buy": "買", "sell": "賣"}[aiString(r["side"])], "價格": aiScale(r["price"], 1, 2), "股數": r["shares"], "損益": aiScale(r["profit"], 1, 0), "持有天數": r["held_days"], "原因": r["reason"]})
		}
		head["交易"], head["頁"], head["還有下一頁"] = rows, m["page"], m["has_more"]
	case "提醒":
		m, err := c.get(path+"/diagnostics", "page", page, "page_size", "100")
		if err != nil {
			return nil, err
		}
		head["提醒"], head["還有下一頁"] = aiPickRows(m["items"], "key=日期", "symbol=代號", "message=內容"), m["has_more"]
	case "每月報酬", "分析":
		m, err := c.get(path + "/analysis")
		if err != nil {
			return nil, err
		}
		if view == "每月報酬" {
			rows := []any{}
			for _, row := range aiRows(m["months"]) {
				r := aiMap(row)
				rows = append(rows, map[string]any{"月份": r["month"], "報酬%": aiPercent(r["return"])})
			}
			head["每月"] = rows
			break
		}
		drawdown := aiMap(m["drawdown"])
		head["最大回落"] = map[string]any{"幅度%": aiPercent(drawdown["depth"]), "高點": drawdown["peak"], "低點": drawdown["trough"], "回到高點": drawdown["recovered"]}
		bench := []any{}
		for _, row := range aiRows(m["benchmarks"]) {
			r := aiMap(row)
			bench = append(bench, map[string]any{"指數": r["name"], "同期報酬%": aiPercent(r["return"]), "策略勝過%": aiPercent(r["excess"])})
		}
		reasons := []any{}
		for _, row := range aiRows(m["exit_reasons"]) {
			r := aiMap(row)
			reasons = append(reasons, map[string]any{"賣出原因": r["reason"], "筆數": r["count"], "勝率%": aiPercent(r["win_rate"]), "平均報酬%": aiPercent(r["average_return"]), "損益": aiScale(r["profit"], 1, 0)})
		}
		head["和大盤比"], head["賣出原因"], head["平均持股比重%"], head["年化波動%"] = bench, reasons, aiPercent(m["exposure"]), aiPercent(m["volatility"])
		if pool := aiMap(m["pool"]); len(pool) > 0 {
			head["選股池"] = map[string]any{"範本": pool["name"], "平均每天檔數": aiScale(pool["average"], 1, 2), "沒有股票的天數": pool["empty"], "買過": pool["bought"], "候選": pool["candidates"]}
		}
		best := func(v any) []any {
			rows := []any{}
			for _, row := range aiRows(v) {
				r := aiMap(row)
				rows = append(rows, map[string]any{"代號": r["symbol"], "名稱": r["name"], "損益": aiScale(r["profit"], 1, 0), "筆數": r["trades"]})
			}
			return rows
		}
		head["賺最多"], head["賠最多"], head["還持有"] = best(m["top_gains"]), best(m["top_losses"]), aiPickRows(m["open_positions"], "symbol=代號", "name=名稱", "entry=買進日", "shares=股數", "profit=未實現損益")
	default:
		result := aiMap(run["result"])
		head["績效"] = aiPerformance(aiMap(result["performance"]), true)
		if m, err := c.get(path + "/analysis"); err == nil {
			bench := map[string]any{}
			for _, row := range aiRows(m["benchmarks"]) {
				r := aiMap(row)
				bench[aiString(r["name"])+"同期報酬%"] = aiPercent(r["return"])
			}
			t := aiMap(m["trades"])
			head["大盤"], head["交易統計"] = bench, map[string]any{"賺的筆數": t["wins"], "賠的筆數": t["losses"], "平均報酬%": aiPercent(t["average_return"]), "平均賺%": aiPercent(t["average_win"]), "平均賠%": aiPercent(t["average_loss"]), "賺賠比": aiScale(t["payoff"], 1, 2), "最長連賺": t["longest_wins"], "最長連賠": t["longest_losses"]}
		}
	}
	head["說明"] = "這是回測研究，不是個人化的投資建議，本站也不是持牌的投資顧問。"
	return head, nil
}

func aiPerformance(p map[string]any, all bool) map[string]any {
	if len(p) == 0 {
		return nil
	}
	out := map[string]any{"總報酬%": aiPercent(p["total_return"]), "最大回落%": aiPercent(p["max_drawdown"]), "勝率%": aiPercent(p["win_rate"])}
	if all {
		out["年化報酬%"], out["夏普值"], out["獲利因子"], out["平均持有天數"] = aiPercent(p["annual_return"]), aiScale(p["sharpe"], 1, 2), aiScale(p["profit_factor"], 1, 2), aiScale(p["average_held_days"], 1, 1)
		out["完成筆數"], out["還持有檔數"], out["費用元"] = p["closed_trades"], p["open_positions"], aiScale(p["fees"], 1, 0)
	}
	return out
}

func aiScriptResult(c *aiCall) (any, error) {
	id := c.number("id", 0, 0, 1<<31-1)
	c.detail = c.text("source")
	if c.text("source") == "Pine選股器" {
		if id == 0 {
			m, err := c.get("/pine-screening-runs")
			if err != nil {
				return nil, err
			}
			return map[string]any{"執行紀錄": aiPickRows(m["items"], "id=編號", "name=名稱", "date=日期", "timeframe=週期", "state=狀態", "done=完成", "total=總檔數")}, nil
		}
		c.detail += " #" + strconv.Itoa(id)
		m, err := c.waitFor(func() (map[string]any, any, error) {
			m, err := c.get("/pine-screening-runs/" + strconv.Itoa(id))
			return m, aiMap(m["run"])["state"], err
		})
		if err != nil {
			return nil, err
		}
		run, rows := aiMap(m["run"]), []any{}
		for _, row := range aiRows(m["items"]) {
			r := aiMap(row)
			line := map[string]any{"代號": r["symbol"], "名稱": r["name"], "收盤": aiMap(r["bar"])["close"], "警示": r["alerts"]}
			for _, x := range aiRows(r["plots"]) {
				if p := aiMap(x); p["title"] != nil {
					line[aiString(p["title"])] = p["value"]
				}
			}
			rows = append(rows, line)
		}
		return map[string]any{"編號": run["id"], "腳本": aiMap(run["pine"])["name"], "日期": run["date"], "狀態": aiJobState(run["state"]), "進度": aiID(run["done"]) + "／" + aiID(run["total"]), "股票": rows}, nil
	}
	if id == 0 {
		rule := c.number("rule", 0, 0, 1<<31-1)
		if rule == 0 {
			return nil, aiProblem{"請填 id（執行編號），或填 rule（腳本通知的編號，從 my_items 取得）列出紀錄"}
		}
		m, err := c.get("/pine-notify/rules/" + strconv.Itoa(rule) + "/runs")
		if err != nil {
			return nil, err
		}
		return map[string]any{"執行紀錄": aiPickRows(m["items"], "id=編號", "trading_date=交易日", "state=狀態", "origin=來源", "sample=試算檔數", "hits=符合檔數", "total=總檔數", "errors=錯誤檔數")}, nil
	}
	c.detail += " #" + strconv.Itoa(id)
	m, err := c.waitFor(func() (map[string]any, any, error) {
		m, err := c.get("/pine-notify/runs/" + strconv.Itoa(id))
		return m, aiMap(m["run"])["state"], err
	})
	if err != nil {
		return nil, err
	}
	run, rows, want := aiMap(m["run"]), []any{}, c.text("text")
	for _, row := range aiRows(m["listed"]) {
		r := aiMap(row)
		words := []string{}
		for _, x := range aiRows(r["texts"]) {
			words = append(words, strings.ReplaceAll(aiString(aiMap(x)["text"]), "\n", " "))
		}
		all := strings.Join(words, "／")
		if want != "" && !strings.Contains(all, want) {
			continue
		}
		rows = append(rows, map[string]any{"代號": r["symbol"], "名稱": r["name"], "產業": r["industry"], "收盤": r["close"], "漲跌": r["change"], "畫出的文字": all})
	}
	head := map[string]any{"編號": run["id"], "腳本": run["name"], "交易日": run["trading_date"], "狀態": aiJobState(run["state"]), "進度": aiID(run["done"]) + "／" + aiID(run["total"]), "列出檔數": len(rows), "股票": rows}
	if want == "" {
		phrases := aiRows(m["phrases"])
		head["常見文字"] = phrases[:min(40, len(phrases))]
	}
	return head, nil
}

func aiTaskStatus(c *aiCall) (any, error) {
	id := c.number("id", 0, 0, 1<<31-1)
	show := func(m map[string]any) map[string]any {
		line := map[string]any{"任務編號": m["id"], "種類": map[string]string{"screening": "快速選股", "backtest": "策略回測", "pine_notify": "Pine腳本通知"}[aiString(m["kind"])], "狀態": aiJobState(m["state"]), "進度": aiID(m["done"]) + "／" + aiID(m["total"]), "訊息": m["message"], "建立": aiMinute(m["created_at"])}
		subject, params := aiMap(m["subject"]), aiMap(m["params"])
		if subject["strategy"] != nil {
			line["內容"] = aiString(subject["strategy"]) + " 第 " + aiID(subject["version"]) + " 版"
		} else if subject["name"] != nil {
			line["內容"] = subject["name"]
		}
		if params["run_id"] != nil {
			line["結果編號"] = params["run_id"]
		}
		return line
	}
	list := func() ([]any, error) {
		m, err := c.get("/jobs", "scope", "user", "page_size", "30")
		return aiRows(m["items"]), err
	}
	if id == 0 {
		rows, err := list()
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, row := range rows {
			out = append(out, show(aiMap(row)))
		}
		return map[string]any{"任務": out, "說明": "結果編號給 screening_result 或 backtest_result 使用"}, nil
	}
	c.detail = "#" + strconv.Itoa(id)
	ask := func() (map[string]any, any, error) {
		m, err := c.get("/jobs/" + strconv.Itoa(id))
		if job := aiMap(m["job"]); job != nil {
			m = job
		}
		return m, m["state"], err
	}
	var m map[string]any
	var err error
	if c.flag("wait") {
		m, err = c.waitFor(ask)
	} else {
		m, _, err = ask()
	}
	if err != nil {
		return nil, err
	}
	return show(m), nil
}

func aiDataStatus(c *aiCall) (any, error) {
	if c.text("symbol") != "" {
		symbol, info, err := c.stock()
		if err != nil {
			return nil, err
		}
		gaps, err := c.get("/coverage/" + url.PathEscape(symbol))
		if err != nil {
			return nil, err
		}
		return map[string]any{"股票": symbol + " " + aiString(info["name"]), "缺口": gaps["items"], "說明": gaps["basis"]}, nil
	}
	m, err := c.get("/overview")
	if err != nil {
		return nil, err
	}
	stats := aiMap(m["stats"])
	out := map[string]any{"最新資料日": stats["last_date"], "有行情檔數": stats["prices_today"], "有法人檔數": stats["institution_today"], "有主力檔數": stats["broker_today"], "上市櫃檔數": stats["current_instruments"],
		"更新時間": "日行情約 17:40、法人約 20:12、主力約 20:33、外資持股與融資券約 21:15～21:45"}
	// What a screening on everything the conditions can read would wait for.
	ready, err := c.send("POST", "/screening-check", map[string]any{"definition": map[string]any{"markets": []string{"twse", "tpex"}, "condition": map[string]any{"op": "and", "children": []any{
		aiReads("close"), aiReads("foreign_net_lots5"), aiReads("broker_net_lots5"), aiReads("margin_change"), aiReads("foreign_holding")}}, "sort": map[string]any{"field": "amount"}, "descending": true}})
	if err == nil {
		out["還沒到齊"] = ready["items"]
	}
	return out, nil
}

func aiReads(field string) map[string]any {
	return map[string]any{"op": "gte", "left": map[string]any{"field": field}, "right": map[string]any{"value": 0}}
}
