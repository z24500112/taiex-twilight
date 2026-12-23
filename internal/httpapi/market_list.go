package httpapi

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"iter"
	"net/http"
	"os"
	"sort"
	"sync"
	"time"

	"github.com/xuri/excelize/v2"
	"twstock/internal/research"
	"twstock/internal/screenexport"
	"twstock/internal/valuation"
)

// Market list columns a user can sort by. The price, change, the trust and
// main-force five-day ratios and 外投本比 (ft1…ft20, the foreign investors'
// and trusts' buying over the capital in foreign_trust_ranks) are columns of
// the list's query; the foreign and large-holder columns come from the
// screening engine (marketColumns).
var marketListSQLSorts = map[string]string{
	"close":  "close",
	"change": "change",
	"trust5": "(metrics->>'e')::float8",
	"main5":  "(metrics->>'g')::float8",
	"ft1":    "ft_ratio1",
	"ft5":    "ft_ratio5",
	"ft10":   "ft_ratio10",
	"ft20":   "ft_ratio20",

	"val_discount": "val_discount",
	"val_river":    "val_river",
	"val_growth":   "val_growth",
	"val_target":   "val_target",
	"val_roe":      "val_roe",
}

var marketListColumnSorts = map[string]string{
	"foreign5":   research.MarketColumnFields[0],
	"holder400":  "large_holder_change400",
	"holder1000": "large_holder_change1000",
}

type marketListRequest struct {
	date, profile string
	rule          int64
	page, size    int
	// columnSort names a market column to sort by in Go after reading every
	// matching row; descending puts the largest first. Missing values last.
	columnSort string
	descending bool
	sql        string
	args       []any
}

// marketList reads the list's filters and order from the request. With paged
// false it selects every matching row (the export and a sort by a market
// column), otherwise one page.
func (s *Server) marketList(r *http.Request, paged bool) (marketListRequest, string) {
	date, profile, rule := s.selection(r.Context(), r)
	q := r.URL.Query()
	m := marketListRequest{date: date, profile: profile, rule: rule}
	m.page, m.size = boundedInt(q.Get("page"), 1, 1, 100000), boundedInt(q.Get("page_size"), 50, 1, 200)
	listing := q.Get("listing")
	if listing != "" && listing != "current" && listing != "historical" && listing != "upcoming" {
		return m, "不支援的掛牌狀態"
	}
	tiers := q["capital_tier"]
	if !research.ValidCapitalTiers(tiers) {
		return m, "股本級距無效"
	}
	order := "watched DESC,(price_date IS NULL),CASE WHEN kind='stock' THEN 0 ELSE 1 END,symbol"
	switch q.Get("capital_order") {
	case "asc":
		order = "paid_capital ASC NULLS LAST,symbol"
	case "desc":
		order = "paid_capital DESC NULLS LAST,symbol"
	case "":
	default:
		return m, "股本排序方向無效"
	}
	dir := q.Get("sort_dir")
	if dir != "" && dir != "asc" && dir != "desc" {
		return m, "排序方向無效"
	}
	if key := q.Get("sort"); key != "" {
		if dir == "" {
			dir = "desc"
		}
		if expr, ok := marketListSQLSorts[key]; ok {
			order = expr + " " + map[string]string{"asc": "ASC", "desc": "DESC"}[dir] + " NULLS LAST,symbol"
		} else if column, ok := marketListColumnSorts[key]; ok {
			m.columnSort, m.descending = column, dir == "desc"
			order = "symbol"
		} else {
			return m, "不支援的排序欄位"
		}
	}
	limit := "LIMIT $10 OFFSET $11"
	if !paged || m.columnSort != "" {
		// Every matching row; the page parameters stay bound (LIMIT NULL).
		limit = "LIMIT NULLIF($10::bigint,$10::bigint) OFFSET 0*$11::bigint"
	}
	m.args = []any{date, profile, rule, user(r).ID, q.Get("q"), q.Get("market"), q.Get("signal"), q.Get("watch") == "true", q.Get("direction"), m.size, (m.page - 1) * m.size, q.Get("group_id"), listing, tiers, q.Get("capital_order")}
	m.sql = `WITH filtered AS(
 SELECT c.paid_capital,c.capital_date,c.capital_tier,i.symbol,i.name,i.market,i.kind,i.industry,i.delisted_on,coalesce(i.listed_on::text,'') AS listed,p.close,p.change,p.volume,p.amount,p.date AS price_date,
 COALESCE(g.list_signal,CASE WHEN i.kind IN ('etf','index','future') THEN 'not_applicable' ELSE 'insufficient' END) list_signal,COALESCE(g.direction,CASE WHEN i.kind IN ('etf','index','future') THEN 'not_applicable' ELSE 'insufficient' END) direction,
 COALESCE(g.status,'missing_data') status,g.metrics,g.missing,g.revision,g.created_at,
 g.evidence->'direction_conditions' AS direction_conditions,
 g.evidence->>'direction_basis' AS direction_basis,
 COALESCE(g.evidence#>'{thresholds,direction_trust_min}',
 (SELECT params->'direction_trust_min' FROM rules WHERE id=$3)) AS direction_trust_min,
 ft.ratio1 ft_ratio1,ft.ratio5 ft_ratio5,ft.ratio10 ft_ratio10,ft.ratio20 ft_ratio20,
 ft.rank1 ft_rank1,ft.rank5 ft_rank5,ft.rank10 ft_rank10,ft.rank20 ft_rank20,
 ft.lots1 ft_lots1,ft.lots5 ft_lots5,ft.lots10 ft_lots10,ft.lots20 ft_lots20,
 vd.discount val_discount,vd.river val_river,vd.growth val_growth,vd.target_change val_target,vd.roe val_roe,
 (watch.symbol IS NOT NULL) watched
 FROM instruments i
 LEFT JOIN LATERAL capital_at(i.symbol,i.kind,NULLIF($1,'')::date) c ON true
 LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=NULLIF($1,'')::date
 LEFT JOIN LATERAL(SELECT * FROM signals WHERE symbol=i.symbol AND date=NULLIF($1,'')::date AND profile=$2 AND rule_id=$3 ORDER BY revision DESC LIMIT 1) g ON true
 LEFT JOIN watchlists watch ON watch.symbol=i.symbol AND watch.user_id=$4
 LEFT JOIN foreign_trust_ranks ft ON ft.symbol=i.symbol AND ft.date=NULLIF($1,'')::date
 LEFT JOIN valuation_days vd ON vd.symbol=i.symbol AND vd.date=NULLIF($1,'')::date AND vd.version='` + valuation.Version + `'
 WHERE (i.kind IN ('stock','etf') OR $8 OR $5<>'') AND ($5='' OR i.symbol ILIKE '%'||$5||'%' OR i.name ILIKE '%'||$5||'%')
 AND ($6='' OR i.market=$6 OR ($6='etf' AND i.kind='etf'))
 AND ($7='' OR g.list_signal=$7 OR ($7='insufficient' AND (g.list_signal IS NULL OR g.list_signal='insufficient')))
 AND ($15::text='' OR c.paid_capital IS NOT NULL)
 AND (coalesce(cardinality($14::text[]),0)=0 OR c.capital_tier=ANY($14))
 AND (NOT $8 OR watch.symbol IS NOT NULL)
 AND ($9='' OR g.direction=$9) AND ($12='' OR EXISTS(SELECT 1 FROM watchlist_group_members gm WHERE gm.user_id=$4 AND gm.symbol=i.symbol AND gm.group_id::text=$12))
 AND ($13='' OR ($13='current' AND (i.listed_on IS NULL OR i.listed_on<=CURRENT_DATE) AND (i.delisted_on IS NULL OR i.delisted_on>CURRENT_DATE))
 OR ($13='historical' AND i.delisted_on<=CURRENT_DATE)
 OR ($13='upcoming' AND i.listed_on>CURRENT_DATE AND (i.delisted_on IS NULL OR i.delisted_on>CURRENT_DATE)))
)
SELECT to_jsonb(t) FROM(SELECT *,count(*) OVER() total_count FROM filtered ORDER BY ` + order + ` ` + limit + `)t`
	return m, ""
}

// marketListItems reads the matching rows, with their market columns, sorted
// and cut to the requested page when paged. It returns the rows and the number
// of matching stocks.
func (s *Server) marketListItems(ctx context.Context, m marketListRequest, paged bool) ([]map[string]any, int, error) {
	items, err := s.S.JSON(ctx, m.sql, m.args...)
	if err != nil {
		return nil, 0, err
	}
	total := 0
	if len(items) > 0 {
		n, _ := items[0]["total_count"].(float64)
		total = int(n)
	}
	if m.columnSort != "" {
		s.marketColumns(ctx, items, m.date)
		sortByMarketColumn(items, m.columnSort, m.descending)
		if paged {
			from := min((m.page-1)*m.size, len(items))
			items = items[from:min(from+m.size, len(items))]
		}
	} else {
		s.marketColumns(ctx, items, m.date)
	}
	for _, item := range items {
		item["percent_direction"] = marketPercentDirection(item)
	}
	return items, total, nil
}

// sortByMarketColumn orders rows by one market column; rows without a value
// follow in symbol order whatever the direction.
func sortByMarketColumn(items []map[string]any, column string, descending bool) {
	value := func(item map[string]any) (float64, bool) {
		columns, _ := item["market_columns"].(map[string]any)
		v, ok := columns[column].(float64)
		return v, ok
	}
	symbol := func(item map[string]any) string { s, _ := item["symbol"].(string); return s }
	sort.SliceStable(items, func(i, j int) bool {
		a, aok := value(items[i])
		b, bok := value(items[j])
		switch {
		case aok != bok:
			return aok
		case aok && a != b:
			if descending {
				return a > b
			}
			return a < b
		}
		return symbol(items[i]) < symbol(items[j])
	})
}

// warmMarketColumns reads the market columns of every listed stock and ETF on
// a date in the background, at most every 25 minutes, so that a sort by one of
// them finds them ready.
var marketColumnWarm struct {
	sync.Mutex
	at map[string]time.Time
}

func (s *Server) warmMarketColumns(date string) {
	if date == "" {
		return
	}
	marketColumnWarm.Lock()
	if marketColumnWarm.at == nil {
		marketColumnWarm.at = map[string]time.Time{}
	}
	due := time.Since(marketColumnWarm.at[date]) > 25*time.Minute
	if due {
		marketColumnWarm.at[date] = time.Now()
	}
	marketColumnWarm.Unlock()
	if !due {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		items, err := s.S.JSON(ctx, `SELECT jsonb_build_object('symbol',symbol,'name',name,'market',market,'kind',kind,
			'listed',coalesce(listed_on::text,'')) FROM instruments WHERE kind IN ('stock','etf')
			AND (listed_on IS NULL OR listed_on<=$1::date) AND (delisted_on IS NULL OR delisted_on>$1::date)`, date)
		if err == nil {
			s.marketColumns(ctx, items, date)
		}
	}()
}

type marketExportColumn struct {
	key, label string
	value      func(map[string]any) any
}

func marketExportColumns(date string) []marketExportColumn {
	metric := func(key string) func(map[string]any) any {
		return func(item map[string]any) any {
			m, _ := item["metrics"].(map[string]any)
			if v, ok := m[key].(float64); ok {
				return v * 100
			}
			return nil
		}
	}
	column := func(key string, percent bool) func(map[string]any) any {
		return func(item map[string]any) any {
			c, _ := item["market_columns"].(map[string]any)
			v, ok := c[key].(float64)
			if !ok {
				return nil
			}
			if percent {
				return v * 100
			}
			return v
		}
	}
	field := func(key string) func(map[string]any) any { return func(item map[string]any) any { return item[key] } }
	percent := func(key string) func(map[string]any) any {
		return func(item map[string]any) any {
			if v, ok := item[key].(float64); ok {
				return v * 100
			}
			return nil
		}
	}
	// The list's labels (web/src/api.ts labels and directionLabel).
	signals := map[string]string{"launch": "閃電發動點", "hold": "續抱", "improve": "主力斜率改善", "bearish": "籌碼轉空", "none": "無訊號", "insufficient": "資料不足", "not_applicable": "不適用"}
	directions := map[string]string{"bullish": "偏多", "bearish": "偏空", "neutral": "無方向", "insufficient": "資料不足", "not_applicable": "不適用"}
	label := func(key string, names map[string]string) func(map[string]any) any {
		return func(item map[string]any) any {
			v, _ := item[key].(string)
			if name, ok := names[v]; ok {
				return name
			}
			return "未判定"
		}
	}
	return []marketExportColumn{
		{"symbol", "股票代號", field("symbol")}, {"name", "股票名稱", field("name")},
		{"market", "市場", func(item map[string]any) any {
			if item["kind"] == "etf" {
				return "ETF"
			}
			return item["market"]
		}},
		{"date", "分析日期", func(map[string]any) any { return date }},
		{"close", "收盤價（元）", field("close")}, {"change", "漲跌（元）", field("change")},
		{"trust5", "投信 5 日／股本（%）", metric("e")}, {"main5", "主力 5 日／股本（%）", metric("g")},
		{"foreign5", "外資 5 日買超／股本（%）", column(research.MarketColumnFields[0], true)},
		{"holder400", "400 張大戶週增減（百分點）", column("large_holder_change400", false)},
		{"holder1000", "1000 張大戶週增減（百分點）", column("large_holder_change1000", false)},
		{"ft1", "外投 1 日／股本（%）", percent("ft_ratio1")}, {"ft_rank1", "外投 1 日排名", field("ft_rank1")},
		{"ft5", "外投 5 日／股本（%）", percent("ft_ratio5")}, {"ft_rank5", "外投 5 日排名", field("ft_rank5")},
		{"ft10", "外投 10 日／股本（%）", percent("ft_ratio10")}, {"ft_rank10", "外投 10 日排名", field("ft_rank10")},
		{"ft20", "外投 20 日／股本（%）", percent("ft_ratio20")}, {"ft_rank20", "外投 20 日排名", field("ft_rank20")},
		{"val_discount", "現價低於中性合理價（%，負數為高於）", percent("val_discount")}, {"val_river", "本益比近五年位置（%）", percent("val_river")},
		{"val_growth", "預估每股盈餘年增率（%）", percent("val_growth")}, {"val_target", "法人目標價 90 天調整（%）", percent("val_target")},
		{"val_roe", "股東權益報酬率近四季（%）", percent("val_roe")},
		{"signal", "籌碼訊號", label("list_signal", signals)}, {"direction", "短線方向", label("direction", directions)},
		{"percent_direction", "%短線方向", func(item map[string]any) any {
			if name, ok := directions[marketPercentDirection(item).Direction]; ok {
				return name
			}
			return "未判定"
		}},
	}
}

// marketListExport writes every row of the market list as filtered and sorted
// on the page, with the columns it shows, as Excel, CSV or JSON.
func (s *Server) marketListExport(w http.ResponseWriter, r *http.Request) {
	format := r.URL.Query().Get("format")
	mime := map[string]string{"csv": "text/csv; charset=utf-8", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "json": "application/json; charset=utf-8"}[format]
	if mime == "" {
		fail(w, 400, "請選擇 Excel、CSV 或 JSON 格式")
		return
	}
	m, msg := s.marketList(r, false)
	if msg != "" {
		fail(w, 400, msg)
		return
	}
	items, _, err := s.marketListItems(r.Context(), m, false)
	if err != nil {
		s.dbError(w, err)
		return
	}
	columns := marketExportColumns(m.date)
	header := make([]screenexport.Column, len(columns))
	for i, c := range columns {
		header[i] = screenexport.Column{Key: c.key, Label: c.label}
	}
	var rows iter.Seq2[map[string]any, error] = func(yield func(map[string]any, error) bool) {
		for _, item := range items {
			row := make(map[string]any, len(columns))
			for _, c := range columns {
				row[c.key] = c.value(item)
			}
			if !yield(row, nil) {
				return
			}
		}
	}
	file, err := os.CreateTemp("", "market-*")
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	output := bufio.NewWriter(file)
	switch format {
	case "csv":
		err = screenexport.WriteCSV(output, header, rows)
	case "xlsx":
		err = screenexport.WriteXLSX(output, header, rows)
	case "json":
		err = screenexport.WriteJSON(output, header, rows)
	}
	if errors.Is(err, excelize.ErrMaxRows) {
		fail(w, 422, "資料超過單張 Excel 工作表容量，請選擇 CSV 或 JSON")
		return
	}
	if err == nil {
		err = output.Flush()
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	date := m.date
	if date == "" {
		date = "latest"
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="market-%s.%s"`, date, format))
	http.ServeContent(w, r, "market."+format, time.Time{}, file)
}
