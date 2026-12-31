package research

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"twstock/internal/store"
)

// poolItemsPerSecond is how many stock-days the screening stage checks a
// second: 2,100 with the heaviest template of the backtests of 2026-12-30
// (2,257,144 in 18 minutes), 8,000 to 19,000 with most; a little under the
// slowest.
const poolItemsPerSecond = 2000

// PoolSummary is a screened pool's backtest (research-v15): the template,
// how many stocks it selected each day, and how many of those were bought.
type PoolSummary struct {
	Name       string            `json:"name"`
	Definition *ScreenDefinition `json:"definition,omitempty"`
	Days       int               `json:"days"`
	Scope      float64           `json:"scope"`
	Min        int               `json:"min"`
	Max        int               `json:"max"`
	Average    float64           `json:"average"`
	Empty      int               `json:"empty"`
	Unknown    float64           `json:"unknown"`
	Candidates int               `json:"candidates"`
	Bought     int               `json:"bought"`
	// Unverified: the template reads fields whose publication time is not
	// verified (集保大戶持股), as the screening page computes them.
	Unverified bool           `json:"unverified"`
	Series     []PoolDayCount `json:"series"`
}

// PoolDayCount is a day's count of stocks selected, of the stocks in scope.
type PoolDayCount struct {
	Date    string `json:"date"`
	Matched int    `json:"matched"`
	Scope   int    `json:"scope"`
}

// screenUnverified: the template reads a field only screening may.
func screenUnverified(sd ScreenDefinition) bool {
	for key := range NeededFields(sd.Research()) {
		if f, _ := FieldByID(key); f.ScreenOnly {
			return true
		}
	}
	return false
}

// poolSummary reads a screened pool's selection; nil before its screening
// is done.
func poolSummary(ctx context.Context, s *store.Store, run int64, d Definition) (*PoolSummary, error) {
	var raw []byte
	if err := s.DB.QueryRow(ctx, `SELECT days FROM backtest_pools WHERE run_id=$1 AND completed_at IS NOT NULL`, run).Scan(&raw); err != nil {
		return nil, nil
	}
	scope := map[string]int{}
	json.Unmarshal(raw, &scope)
	out := &PoolSummary{Name: d.Screen.Name, Definition: d.Screen.Definition, Days: len(scope), Series: []PoolDayCount{}}
	if d.Screen.Definition != nil {
		out.Unverified = screenUnverified(*d.Screen.Definition)
	}
	matched, unknown := map[string]int{}, map[string]int{}
	for _, q := range []struct {
		into  map[string]int
		array string
	}{{matched, "matched"}, {unknown, "unknown"}} {
		rows, err := s.DB.Query(ctx, `SELECT d::text,count(*) FROM backtest_screen_stocks s, unnest(s.`+q.array+`) d WHERE s.run_id=$1 GROUP BY 1`, run)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var day string
			var n int
			rows.Scan(&day, &n)
			q.into[day] = n
		}
		rows.Close()
	}
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FILTER (WHERE cardinality(matched)>0) FROM backtest_screen_stocks WHERE run_id=$1`, run).Scan(&out.Candidates); err != nil {
		return nil, err
	}
	if err := s.DB.QueryRow(ctx, `SELECT count(DISTINCT x->>'symbol') FROM backtest_steps t, jsonb_array_elements(t.trades) x WHERE t.run_id=$1 AND x->>'side'='buy'`, run).Scan(&out.Bought); err != nil {
		return nil, err
	}
	days := make([]string, 0, len(scope))
	for day := range scope {
		days = append(days, day)
	}
	sort.Strings(days)
	total, inScope, unknowns := 0, 0, 0
	out.Min = math.MaxInt
	for _, day := range days {
		n := matched[day]
		out.Series = append(out.Series, PoolDayCount{day, n, scope[day]})
		total, inScope, unknowns = total+n, inScope+scope[day], unknowns+unknown[day]
		out.Min, out.Max = min(out.Min, n), max(out.Max, n)
		if n == 0 {
			out.Empty++
		}
	}
	if len(days) == 0 {
		out.Min = 0
		return out, nil
	}
	out.Average, out.Scope, out.Unknown = float64(total)/float64(len(days)), float64(inScope)/float64(len(days)), float64(unknowns)/float64(len(days))
	return out, nil
}

// PoolDay is a screened pool's selection on a day: the stocks selected, each
// marked when it was bought the next open, and the day's scope.
func PoolDay(ctx context.Context, s *store.Store, run int64, date string) (map[string]any, error) {
	if !validDate(date) {
		return nil, fmt.Errorf("日期格式不正確")
	}
	var raw []byte
	if err := s.DB.QueryRow(ctx, `SELECT days FROM backtest_pools WHERE run_id=$1`, run).Scan(&raw); err != nil {
		return nil, fmt.Errorf("此回測沒有連動快速選股，或選股尚未完成")
	}
	scope := map[string]int{}
	json.Unmarshal(raw, &scope)
	stocks, err := s.JSON(ctx, `SELECT jsonb_build_object('symbol',s.symbol,'name',coalesce(i.name,s.symbol),
		'bought',EXISTS(SELECT 1 FROM backtest_steps t, jsonb_array_elements(t.trades) x WHERE t.run_id=$1 AND x->>'side'='buy' AND x->>'symbol'=s.symbol AND left(x->>'signal',10)=$2))
		FROM backtest_screen_stocks s LEFT JOIN instruments i ON i.symbol=s.symbol WHERE s.run_id=$1 AND $2::date=ANY(s.matched) ORDER BY s.symbol`, run, date)
	if err != nil {
		return nil, err
	}
	var unknown int
	s.DB.QueryRow(ctx, `SELECT count(*) FROM backtest_screen_stocks WHERE run_id=$1 AND $2::date=ANY(unknown)`, run, date).Scan(&unknown)
	_, trading := scope[date]
	return map[string]any{"date": date, "trading_day": trading, "scope": scope[date], "matched": stocks, "unknown": unknown}, nil
}

// InspectScreened is the check before a screened pool's backtest: the
// template's scope and trading days, and how long screening them may take.
// The data of the stocks selected is checked, and filled, after screening.
func InspectScreened(ctx context.Context, s *store.Store, d Definition, start, end string, uid int64) (map[string]any, error) {
	if err := CheckRange(start, end); err != nil {
		return nil, err
	}
	if d.Screen == nil || d.Screen.Definition == nil {
		return nil, fmt.Errorf("此版本缺少選股範本內容，請重新發布策略")
	}
	sd := *d.Screen.Definition
	dates, err := ScreenDates(ctx, s, start, end)
	if err != nil {
		return nil, err
	}
	scope, err := ScreenUniverse(ctx, s.DB, sd, dates[len(dates)-1], uid, nil)
	if err != nil {
		return nil, err
	}
	minutes := int(math.Ceil(float64(len(scope)*len(dates)) / poolItemsPerSecond / 60))
	warnings := []string{fmt.Sprintf("連動快速選股「%s」：先在 %d 個交易日、每天約 %d 檔的範圍選股，預估約 %d 分鐘；之後只檢查曾經入選的股票資料，缺漏時%s。", d.Screen.Name, len(dates), len(scope), max(minutes, 1), "排程補抓並等待補完")}
	if screenUnverified(sd) {
		warnings = append(warnings, "選股範本用到集保大戶持股等公布時間未驗證的欄位，與快速選股頁算法相同；回測結果僅供研究參考。")
	}
	return map[string]any{"ready": true, "screened": true, "symbols": len(scope), "days": len(dates), "estimated_minutes": max(minutes, 1),
		"price_rows": 0, "estimated_requests": 0, "warnings": warnings, "missing": []any{}}, nil
}

// PoolStatus is whether a strategy's template selects a stock on a day, as
// the screening page decides it.
func PoolStatus(ctx context.Context, s *store.Store, sd ScreenDefinition, symbol, date string, uid int64) (map[string]any, error) {
	scope, err := ScreenUniverse(ctx, s.DB, sd, date, uid, nil)
	if err != nil {
		return nil, err
	}
	for _, inst := range scope {
		if inst.Symbol != symbol {
			continue
		}
		input := Input{Engine: EngineVersion, Instrument: inst, Daily: []Bar{}, Sources: []map[string]any{}}
		if inst.Market != "unknown" {
			if input, err = LoadScreenVersion(ctx, s, sd.Research(), inst, date, EngineVersion); err != nil {
				return nil, err
			}
		}
		r := ScreenEvaluate(sd, input, date)
		return map[string]any{"status": r["status"], "explanation": r["explanation"], "missing": r["missing"]}, nil
	}
	return map[string]any{"status": "out"}, nil
}
