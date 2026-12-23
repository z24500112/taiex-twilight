package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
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

// heatmapScope picks a day's stocks by kind ($2) and market ($3); market is
// the column that names it.
func heatmapScope(market string) string {
	return `($2='all' OR i.kind=$2) AND ($3='all' OR ($3='listed' AND ` + market + ` IN ('twse','tpex')) OR ` + market + `=$3)`
}

const (
	heatmapWatched = `'watched',EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=i.symbol AND w.user_id=$1)`
	heatmapValue   = `'market_value',mv.payload->'market_value','market_value_date',mv.date`
)

// heatmapQuotes are the live quotes; heatmapPrices a past day's official
// prices, in the same words.
var (
	heatmapQuotes = `SELECT q.payload || jsonb_build_object('industry',i.industry,'kind',i.kind,'market',i.market,'trading_date',q.trading_date,'source_time',q.source_time,'fetched_at',q.fetched_at,` + heatmapValue + `,` + heatmapWatched + `)
 FROM realtime_quotes q JOIN instruments i USING(symbol) LEFT JOIN LATERAL(SELECT payload,date FROM dataset_records WHERE dataset='TaiwanStockMarketValue' AND symbol=q.symbol AND date<=q.trading_date ORDER BY date DESC LIMIT 1) mv ON true WHERE ` + heatmapScope("i.market") + ` ORDER BY q.symbol`
	heatmapPrices = `SELECT jsonb_build_object('symbol',i.symbol,'name',i.name,'industry',i.industry,'kind',i.kind,'market',p.market,'trading_date',p.date,'open',p.open,'high',p.high,'low',p.low,'close',p.close,'change',p.change,
  'change_rate',CASE WHEN p.close-p.change>0 THEN round((p.change/(p.close-p.change)*100)::numeric,2) END,'total_volume',p.volume,'total_amount',p.amount,` + heatmapValue + `,` + heatmapWatched + `)
 FROM prices p JOIN instruments i USING(symbol) LEFT JOIN LATERAL(SELECT payload,date FROM dataset_records WHERE dataset='TaiwanStockMarketValue' AND symbol=p.symbol AND date<=p.date ORDER BY date DESC LIMIT 1) mv ON true WHERE p.date=$4::date AND p.close>0 AND ` + heatmapScope("p.market") + ` ORDER BY i.symbol`
	heatmapTraded = `SELECT EXISTS(SELECT 1 FROM realtime_quotes q JOIN instruments i USING(symbol) WHERE $1::bigint IS NOT NULL AND q.trading_date=$4::date AND (q.source_time AT TIME ZONE 'Asia/Taipei')::date=$4::date AND (q.payload->>'total_amount')::numeric>0 AND ` + heatmapScope("i.market") + `)`
)

// heatmapKept is how many trading days the map goes back (user, 2026-12-24).
const heatmapKept = 20

// heatmapDays are the days the map can show, newest first. The first is
// today once something has traded, and until then the trading day before:
// past midnight the map was empty until the open (user, 2026-12-24).
func (s *Server) heatmapDays(ctx context.Context, uid int64, kind, market, today string) ([]string, error) {
	var traded bool
	if err := s.S.DB.QueryRow(ctx, heatmapTraded, uid, kind, market, today).Scan(&traded); err != nil {
		return nil, err
	}
	days := []string{}
	if traded {
		days = append(days, today)
	}
	rows, err := s.S.DB.Query(ctx, `WITH RECURSIVE d(day) AS (SELECT max(date) FROM prices WHERE date<$1::date UNION ALL SELECT (SELECT max(date) FROM prices WHERE date<d.day) FROM d WHERE d.day IS NOT NULL)
 SELECT day::text FROM d WHERE day IS NOT NULL LIMIT $2`, today, heatmapKept-len(days))
	if err != nil {
		return nil, err
	}
	past, err := pgx.CollectRows(rows, pgx.RowTo[string])
	return append(days, past...), err
}

func (s *Server) realtimeHeatmap(w http.ResponseWriter, r *http.Request) {
	now := store.TaipeiNow()
	today := now.Format(time.DateOnly)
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
	days, e := s.heatmapDays(r.Context(), user(r).ID, kind, market, today)
	if e != nil {
		s.dbError(w, e)
		return
	}
	date := ""
	if len(days) > 0 {
		date = days[0]
	}
	if asked := q.Get("date"); asked != "" {
		if !slices.Contains(days, asked) {
			fail(w, 400, fmt.Sprintf("只能看最近 %d 個交易日", heatmapKept))
			return
		}
		date = asked
	}
	var rows []map[string]any
	excluded := 0
	if date == today {
		if rows, e = s.S.JSON(r.Context(), heatmapQuotes, user(r).ID, kind, market); e == nil {
			rows, excluded = currentQuoteRows(rows, today)
		}
	} else if date != "" {
		rows, e = s.S.JSON(r.Context(), heatmapPrices, user(r).ID, kind, market, date)
	}
	if e != nil {
		s.dbError(w, e)
		return
	}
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
	write(w, 200, map[string]any{"items": items, "missing": missing, "excluded_count": excluded, "industries": list, "basis": basis, "server_time": now,
		"date": date, "days": days, "today": today})
}
