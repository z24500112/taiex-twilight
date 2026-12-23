package httpapi

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"twstock/internal/provider"
	"twstock/internal/store"
)

// The exchanges' lists give many stocks two or three categories, one of them
// a wide one: 台積電 is both 半導體業 and 電子工業 (250 stocks on 2026-12-23).
// 熱力圖 groups by the narrow one (user, 2026-12-23).
var (
	wideIndustries = map[string]string{"電子工業": "其他電子業", "化學生技醫療": "生技醫療業", "其他": "其他", "創新板股票": "創新板", "創新版股票": "創新板"}
	// The two markets write the same industry in two ways.
	industryNames = map[string]string{"其他電子類": "其他電子業", "電子通路類": "電子通路業", "金融業": "金融保險", "觀光事業": "觀光餐旅",
		"數位雲端類": "數位雲端", "電子商務業": "數位雲端", "綠能環保類": "綠能環保", "居家生活類": "居家生活", "運動休閒類": "運動休閒", "農業科技": "農業科技業"}
)

// narrowIndustry picks a stock's industry from its categories, newest first.
func narrowIndustry(categories []string) string {
	wide := ""
	for _, c := range categories {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if name, ok := wideIndustries[c]; ok {
			if wide == "" || wide == "其他" {
				wide = name
			}
			continue
		}
		if name, ok := industryNames[c]; ok {
			return name
		}
		return c
	}
	return wide
}

// industryCache keeps each stock's narrow industry; the lists change a few
// times a month.
type industryCache struct {
	mu   sync.Mutex
	at   time.Time
	list map[string]string
}

const industryCacheFor = time.Hour

func (s *Server) industries(ctx context.Context) (map[string]string, error) {
	c := &s.heatIndustries
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.list != nil && time.Since(c.at) < industryCacheFor {
		return c.list, nil
	}
	rows, err := s.S.DB.Query(ctx, `SELECT symbol,array_agg(COALESCE(payload->>'industry_category','') ORDER BY date DESC,revision DESC,record_key) FROM dataset_records WHERE dataset='TaiwanStockInfo' GROUP BY symbol`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := map[string]string{}
	for rows.Next() {
		var symbol string
		var categories []string
		if err := rows.Scan(&symbol, &categories); err != nil {
			return nil, err
		}
		if name := narrowIndustry(categories); name != "" {
			list[symbol] = name
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	c.list, c.at = list, time.Now()
	return list, nil
}

// heatmapFields are what 熱力圖 shows of a quote: the page asks for the whole
// market every ten seconds.
var heatmapFields = []string{"symbol", "name", "kind", "market", "open", "high", "low", "close", "change", "change_rate", "total_volume", "total_amount",
	"market_value", "market_value_date", "industry", "watched", "trading_date", "source_time", "fetched_at", "value"}

func (s *Server) realtimeHeatmap(w http.ResponseWriter, r *http.Request) {
	now := store.TaipeiNow()
	date := now.Format("2006-01-02")
	q := r.URL.Query()
	market, kind, basis := q.Get("market"), q.Get("kind"), q.Get("basis")
	if market == "" {
		market = "listed"
	}
	if kind == "" {
		kind = "stock"
	}
	if basis == "" {
		basis = "amount"
	}
	if basis != "amount" && basis != "market_value" {
		fail(w, 400, "未知面積依據")
		return
	}
	names, e := s.industries(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	rows, e := s.S.JSON(r.Context(), `SELECT q.payload || jsonb_build_object('industry',i.industry,'kind',i.kind,'market',i.market,'trading_date',q.trading_date,'source_time',q.source_time,'fetched_at',q.fetched_at,'market_value',mv.payload->'market_value','market_value_date',mv.date,'watched',EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=q.symbol AND w.user_id=$1)) FROM realtime_quotes q JOIN instruments i USING(symbol) LEFT JOIN LATERAL(SELECT payload,date FROM dataset_records WHERE dataset='TaiwanStockMarketValue' AND symbol=q.symbol AND date<=q.trading_date ORDER BY date DESC LIMIT 1) mv ON true WHERE ($2='all' OR i.kind=$2) AND ($3='all' OR ($3='listed' AND i.market IN ('twse','tpex')) OR i.market=$3) ORDER BY q.symbol`, user(r).ID, kind, market)
	if e != nil {
		s.dbError(w, e)
		return
	}
	rows, excluded := currentQuoteRows(rows, date)
	items := []map[string]any{}
	industries := map[string]int{}
	missing := 0
	search := strings.ToLower(q.Get("q"))
	for _, r := range rows {
		industry := provider.S(r, "industry")
		if name, ok := names[provider.S(r, "symbol")]; ok && provider.S(r, "kind") != "etf" {
			industry = name
		}
		if industry == "" {
			industry = "未分類"
		}
		r["industry"] = industry
		industries[industry]++
		if q.Get("watch") == "1" && r["watched"] != true {
			continue
		}
		if ind := q.Get("industry"); ind != "" && industry != ind {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(provider.S(r, "symbol")+provider.S(r, "name")), search) {
			continue
		}
		key := "total_amount"
		if basis == "market_value" {
			key = "market_value"
		}
		value := provider.N(r, key)
		if value == nil || *value <= 0 {
			missing++
			continue
		}
		r["value"] = *value
		item := map[string]any{}
		for _, field := range heatmapFields {
			item[field] = r[field]
		}
		items = append(items, item)
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i]["value"].(float64) > items[j]["value"].(float64) })
	if q.Get("top") == "5" {
		counts := map[string]int{}
		subset := []map[string]any{}
		for _, r := range items {
			ind := provider.S(r, "industry")
			if counts[ind] < 5 {
				subset = append(subset, r)
				counts[ind]++
			}
		}
		items = subset
	}
	list := []map[string]any{}
	for name, count := range industries {
		list = append(list, map[string]any{"name": name, "count": count})
	}
	sort.Slice(list, func(i, j int) bool { return list[i]["name"].(string) < list[j]["name"].(string) })
	write(w, 200, map[string]any{"items": items, "missing": missing, "excluded_count": excluded, "industries": list, "date": date, "basis": basis, "server_time": now})
}
