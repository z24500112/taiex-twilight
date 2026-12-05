package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/research"
)

func (s *Server) overview(w http.ResponseWriter, r *http.Request) {
	date, profile, rule := s.selection(r.Context(), r)
	s.cached(w, r, fmt.Sprintf("overview:analysis-progress-v1:%s:%s:%d:%s", date, profile, rule, time.Now().UTC().Add(8*time.Hour).Format("2006-01-02")), func() (any, error) {
		ctx := r.Context()
		stats, e := s.S.JSON(ctx, `SELECT jsonb_build_object(
  'instruments',(SELECT count(*) FROM instruments WHERE kind IN ('stock','etf')),
  'current_instruments',(SELECT count(*) FROM instruments WHERE kind IN ('stock','etf') AND (listed_on IS NULL OR listed_on<=CURRENT_DATE) AND (delisted_on IS NULL OR delisted_on>CURRENT_DATE)),
  'historical_instruments',(SELECT count(*) FROM instruments WHERE kind IN ('stock','etf') AND delisted_on<=CURRENT_DATE),
  'upcoming_instruments',(SELECT count(*) FROM instruments WHERE kind IN ('stock','etf') AND listed_on>CURRENT_DATE AND (delisted_on IS NULL OR delisted_on>CURRENT_DATE)),
  'listing_date',CURRENT_DATE,
  'listing_sync',(SELECT jsonb_build_object('date',date,'state',state,'attempts',attempts,'next_attempt',next_attempt,'error',error,'finished_at',finished_at) FROM official_listing_runs ORDER BY date DESC LIMIT 1),
  'listing_audit',(SELECT value-'symbols'-'excluded' FROM settings WHERE key='official_listing_audit'),
  'price_rows',(SELECT count(*) FROM prices),
  'prices_today',(SELECT count(*) FROM prices WHERE date=NULLIF($1,'')::date),
  'institution_today',(SELECT count(*) FROM institutional WHERE date=NULLIF($1,'')::date),
  'broker_today',(SELECT count(*) FROM broker_daily WHERE date=NULLIF($1,'')::date),
  'first_date',(SELECT min(date) FROM prices),
  'last_date',(SELECT max(date) FROM prices),
  'imported_rows',(SELECT count(*) FROM imported_metrics))`, date)
		if e != nil {
			return nil, e
		}
		counts, e := s.S.JSON(ctx, `SELECT jsonb_build_object('signal',list_signal,'direction',direction,'status',status,'count',count(*),'updated_at',max(created_at))
  FROM (SELECT DISTINCT ON(symbol) symbol,list_signal,direction,status,created_at FROM signals
  WHERE date=NULLIF($1,'')::date AND profile=$2 AND rule_id=$3 ORDER BY symbol,revision DESC) t
  GROUP BY list_signal,direction,status`, date, profile, rule)
		if e != nil {
			return nil, e
		}
		markets, e := s.S.JSON(ctx, "SELECT jsonb_build_object('market',market,'kind',kind,'count',count(*)) FROM instruments WHERE kind IN ('stock','etf') GROUP BY market,kind ORDER BY market")
		if e != nil {
			return nil, e
		}
		return map[string]any{"date": date, "profile": profile, "rule_id": rule, "stats": stats[0], "signals": counts, "markets": markets}, nil
	})
}
func (s *Server) instruments(w http.ResponseWriter, r *http.Request) {
	date, profile, rule := s.selection(r.Context(), r)
	q := r.URL.Query()
	page, size := boundedInt(q.Get("page"), 1, 1, 100000), boundedInt(q.Get("page_size"), 50, 1, 200)
	listing := q.Get("listing")
	if listing != "" && listing != "current" && listing != "historical" && listing != "upcoming" {
		fail(w, 400, "不支援的掛牌狀態")
		return
	}
	tiers := q["capital_tier"]
	if !research.ValidCapitalTiers(tiers) {
		fail(w, 400, "股本級距無效")
		return
	}
	order := "watched DESC,(price_date IS NULL),CASE WHEN kind='stock' THEN 0 ELSE 1 END,symbol"
	switch q.Get("capital_order") {
	case "asc":
		order = "paid_capital ASC NULLS LAST,symbol"
	case "desc":
		order = "paid_capital DESC NULLS LAST,symbol"
	case "":
	default:
		fail(w, 400, "股本排序方向無效")
		return
	}
	args := []any{date, profile, rule, user(r).ID, q.Get("q"), q.Get("market"), q.Get("signal"), q.Get("watch") == "true", q.Get("direction"), size, (page - 1) * size, q.Get("group_id"), listing, tiers, q.Get("capital_order")}
	base := `WITH filtered AS(
 SELECT c.paid_capital,c.capital_date,c.capital_tier,i.symbol,i.name,i.market,i.kind,i.industry,i.delisted_on,coalesce(i.listed_on::text,'') AS listed,p.close,p.change,p.volume,p.amount,p.date AS price_date,
 COALESCE(g.list_signal,CASE WHEN i.kind IN ('etf','index','future') THEN 'not_applicable' ELSE 'insufficient' END) list_signal,COALESCE(g.direction,CASE WHEN i.kind IN ('etf','index','future') THEN 'not_applicable' ELSE 'insufficient' END) direction,
 COALESCE(g.status,'missing_data') status,g.metrics,g.missing,g.revision,g.created_at,
 g.evidence->'direction_conditions' AS direction_conditions,
 g.evidence->>'direction_basis' AS direction_basis,
 COALESCE(g.evidence#>'{thresholds,direction_trust_min}',
 (SELECT params->'direction_trust_min' FROM rules WHERE id=$3)) AS direction_trust_min,
 (watch.symbol IS NOT NULL) watched
 FROM instruments i
 LEFT JOIN LATERAL capital_at(i.symbol,i.kind,NULLIF($1,'')::date) c ON true
 LEFT JOIN prices p ON p.symbol=i.symbol AND p.date=NULLIF($1,'')::date
 LEFT JOIN LATERAL(SELECT * FROM signals WHERE symbol=i.symbol AND date=NULLIF($1,'')::date AND profile=$2 AND rule_id=$3 ORDER BY revision DESC LIMIT 1) g ON true
 LEFT JOIN watchlists watch ON watch.symbol=i.symbol AND watch.user_id=$4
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
SELECT to_jsonb(t) FROM(SELECT *,count(*) OVER() total_count FROM filtered ORDER BY ` + order + ` LIMIT $10 OFFSET $11)t`
	items, e := s.S.JSON(r.Context(), base, args...)
	if e != nil {
		s.dbError(w, e)
		return
	}
	total := float64(0)
	if len(items) > 0 {
		total, _ = items[0]["total_count"].(float64)
	}
	for _, item := range items {
		item["percent_direction"] = marketPercentDirection(item)
	}
	s.marketColumns(r.Context(), items, date)
	write(w, 200, map[string]any{"items": items, "total": total, "page": page, "page_size": size, "date": date, "profile": profile, "rule_id": rule})
}

// The market list refreshes every 20 seconds; its columns for a stock and
// date are read again at most every five minutes.
type marketColumnEntry struct {
	values  map[string]any
	expires time.Time
}

var marketColumnCache sync.Map

// Expired entries are removed at most every five minutes, so the cache holds
// only the stocks and dates read in the last few minutes.
var marketColumnSweep struct {
	sync.Mutex
	next time.Time
}

func sweepMarketColumns(now time.Time) {
	marketColumnSweep.Lock()
	due := !now.Before(marketColumnSweep.next)
	if due {
		marketColumnSweep.next = now.Add(5 * time.Minute)
	}
	marketColumnSweep.Unlock()
	if !due {
		return
	}
	marketColumnCache.Range(func(key, value any) bool {
		if !now.Before(value.(marketColumnEntry).expires) {
			marketColumnCache.Delete(key)
		}
		return true
	})
}

// marketColumns adds the foreign five-day buying over the capital and the
// weekly change of the 400- and 1,000-lot holders to each listed stock and
// ETF of the page, as the screening fields of the same names on the list's
// date. A stock whose data cannot be read keeps the columns empty.
func (s *Server) marketColumns(ctx context.Context, items []map[string]any, date string) {
	if date == "" {
		return
	}
	sweepMarketColumns(time.Now())
	var wg sync.WaitGroup
	slots := make(chan struct{}, 8)
	for _, item := range items {
		kind, _ := item["kind"].(string)
		if kind != "stock" && kind != "etf" {
			continue
		}
		inst := research.Instrument{}
		inst.Symbol, _ = item["symbol"].(string)
		inst.Name, _ = item["name"].(string)
		inst.Market, _ = item["market"].(string)
		inst.Kind = kind
		inst.Listed, _ = item["listed"].(string)
		wg.Add(1)
		go func(item map[string]any) {
			defer wg.Done()
			key := inst.Symbol + "|" + date
			if cached, ok := marketColumnCache.Load(key); ok && time.Now().Before(cached.(marketColumnEntry).expires) {
				item["market_columns"] = cached.(marketColumnEntry).values
				return
			}
			slots <- struct{}{}
			defer func() { <-slots }()
			values, err := research.MarketColumns(ctx, s.S, inst, date)
			if err != nil {
				return
			}
			marketColumnCache.Store(key, marketColumnEntry{values, time.Now().Add(5 * time.Minute)})
			item["market_columns"] = values
		}(item)
	}
	wg.Wait()
}

func marketPercentDirection(item map[string]any) analysis.DirectionResult {
	if item["direction"] == "not_applicable" {
		return analysis.DirectionResult{Direction: "not_applicable"}
	}
	metrics, ok := item["metrics"].(map[string]any)
	if !ok {
		return analysis.DirectionResult{Direction: "insufficient"}
	}
	number := func(value any) *float64 {
		n, ok := value.(float64)
		if !ok {
			return nil
		}
		return &n
	}
	m := analysis.Metrics{
		M1: number(metrics["m1"]), M5: number(metrics["m5"]), M10: number(metrics["m10"]), M20: number(metrics["m20"]),
		BrokerDays: number(metrics["broker_days"]), TrustDays: number(metrics["trust_days"]), TrustRatio: number(metrics["trust_ratio"]),
	}
	return analysis.EvaluateDirection(m, "", number(item["direction_trust_min"]))
}
func (s *Server) instrument(w http.ResponseWriter, r *http.Request) {
	date, _, _ := s.selection(r.Context(), r)
	symbol := r.PathValue("symbol")
	rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(i)||jsonb_build_object('paid_capital',c.paid_capital,'capital_tier',c.capital_tier,'capital_date',c.capital_date)
    ||jsonb_build_object('pine_split_history',`+pineSplitHistory+`,'pine_reference_price',`+pineReferencePrice+`)
    ||jsonb_strip_nulls(jsonb_build_object('pine_shareholders',COALESCE(`+pineReportedShareholders+`,`+pineGenericShareholders+`),
      'pine_shares_outstanding_total',sh.total,'pine_shares_outstanding_float',`+pineInsiderFloat+`,
      'pine_industry_category',`+pineIndustryCategory+`))
    FROM instruments i LEFT JOIN LATERAL capital_at(i.symbol,i.kind,NULLIF($2,'')::date) c ON true
    LEFT JOIN LATERAL (SELECT COALESCE(`+pineProfileShares+`,`+pineGenericProfileShares+`) AS total) sh ON true
    WHERE i.symbol=$1`,
		symbol, date, hasDatedSplitNotice(symbol, date), pineShareholderDisclosures, pineProfileShareDisclosures)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到標的")
		return
	}
	periods, e := s.S.JSON(r.Context(), "SELECT to_jsonb(p) FROM market_periods p WHERE symbol=$1 ORDER BY from_date", symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	rows[0]["market_periods"] = periods
	write(w, 200, rows[0])
}

// The observed Taiwan quote grids use the selected trading day's auction
// reference for the whole execution. Prices can cross tiers during that
// session, and a corporate action can change the reference's price basis.
const pineReferencePrice = `COALESCE(
    (SELECT p.price FROM (
      SELECT revision, CASE WHEN jsonb_typeof(payload->'reference_price')='number'
        THEN (payload->>'reference_price')::numeric END AS price
      FROM dataset_records WHERE symbol=i.symbol AND dataset='TaiwanStockPriceLimit' AND date=NULLIF($2,'')::date
    ) p WHERE p.price>0 ORDER BY p.revision DESC LIMIT 1),
    (SELECT p.close FROM prices p WHERE p.symbol=i.symbol AND p.date<NULLIF($2,'')::date AND p.close>0
      ORDER BY p.date DESC LIMIT 1))`

func (s *Server) prices(w http.ResponseWriter, r *http.Request) {
	history := r.URL.Query().Get("history")
	if history != "" && history != "all" {
		fail(w, 400, "不支援的行情範圍")
		return
	}
	all := history == "all"
	if all && r.URL.Query().Get("start") != "" {
		fail(w, 400, "全歷史模式請勿指定開始日期")
		return
	}
	mode := "range"
	if all {
		mode = "all"
	}
	date, _, _ := s.selection(r.Context(), r)
	end := r.URL.Query().Get("end")
	if !analysis.ValidDate(end) {
		end = date
	}
	if end == "" {
		write(w, 200, priceHistoryPayload(nil, mode))
		return
	}
	start := r.URL.Query().Get("start")
	if !analysis.ValidDate(start) {
		t, _ := time.Parse("2006-01-02", end)
		start = t.AddDate(0, -6, 0).Format("2006-01-02")
	}
	symbol := r.PathValue("symbol")
	cte := `WITH price_rows AS (SELECT p.*,lag(date) OVER(ORDER BY date) previous_date FROM prices p WHERE symbol=$1)`
	fields, joins := "", ""
	pineVolume := r.URL.Query().Get("volume_basis") == "twse_non_block"
	if pineVolume {
		cte += pineVolumeCTEs
		fields, joins = pineVolumeFields, pineVolumeJoins
	}
	prefix := cte + ` SELECT to_jsonb(t)-'previous_date' FROM(SELECT p.*,` + fields + `
 (i.trust_buy-i.trust_sell) trust_net,(i.foreign_buy-i.foreign_sell) foreign_net,(b.top_buy-b.top_sell) broker_net,
 COALESCE(b.confirmed_no_trades,false) confirmed_no_trades,
 EXISTS(SELECT 1 FROM calendar c WHERE c.is_open AND c.date>p.previous_date AND c.date<p.date
 AND NOT EXISTS(SELECT 1 FROM instrument_events ev WHERE ev.symbol=p.symbol AND ev.kind='suspension'
 AND ev.start_date<=c.date AND (ev.resume_date IS NULL OR c.date<ev.resume_date))) gap_before
 FROM price_rows p LEFT JOIN institutional i USING(symbol,date) LEFT JOIN effective_broker_daily b USING(symbol,date)` + joins
	query := prefix + ` WHERE ($2::date IS NULL OR p.date >= $2) AND p.date <= $3 ORDER BY p.date`
	args := []any{symbol, start, end}
	key := "prices:v2:range:" + symbol + ":" + start + ":" + end
	if all {
		args[1] = nil
		key = "prices:v2:all:" + symbol + ":" + end
	} else {
		query += " LIMIT 6000"
	}
	query += ")t"
	if pineVolume {
		args = append(args, pineBlockRows(pineTWSEBlockHistory, symbol), pineBlockRows(pineExchangeBlockHistory, symbol))
		key += ":pine-non-block:v4"
	}
	s.cached(w, r, key, func() (any, error) {
		rows, err := s.S.JSON(r.Context(), query, args...)
		if err != nil {
			return nil, err
		}
		return priceHistoryPayload(rows, mode), nil
	})
}
func priceHistoryPayload(rows []map[string]any, mode string) map[string]any {
	if rows == nil {
		rows = []map[string]any{}
	}
	var from, to any
	if len(rows) > 0 {
		from = rows[0]["date"]
		to = rows[len(rows)-1]["date"]
	}
	return map[string]any{"items": rows, "basis": "unadjusted", "history": mode, "available_from": from, "available_to": to, "total": len(rows)}
}
func (s *Server) signals(w http.ResponseWriter, r *http.Request) {
	date, profile, rule := s.selection(r.Context(), r)
	symbol := r.PathValue("symbol")
	rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM(SELECT DISTINCT ON(date) * FROM signals
 WHERE symbol=$1 AND date<=NULLIF($2,'')::date AND profile=$3 AND rule_id=$4 AND (NOT $5 OR date=NULLIF($2,'')::date)
 ORDER BY date DESC,revision DESC LIMIT 200)t ORDER BY date DESC`, symbol, date, profile, rule, r.URL.Query().Get("exact") == "true")
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows, "date": date, "profile": profile, "rule_id": rule})
}
func (s *Server) watchlist(w http.ResponseWriter, r *http.Request) {
	rows, e := s.S.JSON(r.Context(), "SELECT to_jsonb(t) FROM(SELECT i.*,w.created_at added_at FROM watchlists w JOIN instruments i USING(symbol) WHERE user_id=$1 ORDER BY w.created_at DESC)t", user(r).ID)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows})
}
func (s *Server) watchAdd(w http.ResponseWriter, r *http.Request) {
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	if e = lockWatch(r.Context(), tx, user(r).ID); e != nil {
		s.dbError(w, e)
		return
	}
	result, e := tx.Exec(r.Context(), "INSERT INTO watchlist_group_members(user_id,group_id,symbol) SELECT $1,g.id,i.symbol FROM instruments i CROSS JOIN watchlist_groups g WHERE i.symbol=$2 AND g.user_id=$1 AND g.is_default ON CONFLICT DO NOTHING", user(r).ID, r.PathValue("symbol"))
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true, "added": result.RowsAffected()})
}
func (s *Server) watchDelete(w http.ResponseWriter, r *http.Request) {
	tx, e := s.S.DB.Begin(r.Context())
	if e != nil {
		s.dbError(w, e)
		return
	}
	defer tx.Rollback(r.Context())
	if e = lockWatch(r.Context(), tx, user(r).ID); e != nil {
		s.dbError(w, e)
		return
	}
	_, e = tx.Exec(r.Context(), "DELETE FROM watchlist_group_members WHERE user_id=$1 AND symbol=$2", user(r).ID, r.PathValue("symbol"))
	if e != nil {
		s.dbError(w, e)
		return
	}
	if e = tx.Commit(r.Context()); e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
func (s *Server) coverage(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	page := boundedInt(q.Get("page"), 1, 1, 100000)
	rows, e := s.S.JSON(r.Context(), `SELECT to_jsonb(t) FROM(SELECT c.*,i.name,i.market,count(*) OVER() total_count
 FROM coverage c LEFT JOIN instruments i USING(symbol) WHERE ($1='' OR c.status=$1) AND ($2='' OR c.symbol=$2)
 ORDER BY checked_at DESC,symbol,dataset LIMIT 50 OFFSET $3)t`, q.Get("status"), q.Get("symbol"), (page-1)*50)
	if e != nil {
		s.dbError(w, e)
		return
	}
	counts, e := s.S.JSON(r.Context(), "SELECT jsonb_build_object('dataset',dataset,'status',status,'count',count(*),'rows',sum(rows)) FROM coverage GROUP BY dataset,status ORDER BY dataset,status")
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows, "summary": counts, "page": page})
}
func (s *Server) coverageSymbol(w http.ResponseWriter, r *http.Request) {
	symbol := r.PathValue("symbol")
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('date',p.date,'confirmed_no_trades',COALESCE(b.confirmed_no_trades,false),'missing',
 to_jsonb(array_remove(ARRAY[CASE WHEN i.trust_buy IS NULL OR i.trust_sell IS NULL THEN 'institutions' END,
 CASE WHEN s.issued IS NULL THEN 'shares' END,CASE WHEN b.symbol IS NULL THEN 'broker' END],NULL)))
 FROM prices p LEFT JOIN institutional i USING(symbol,date) LEFT JOIN effective_broker_daily b USING(symbol,date)
 LEFT JOIN LATERAL(SELECT issued FROM shares WHERE symbol=p.symbol AND date<=p.date ORDER BY date DESC LIMIT 1)s ON true
 WHERE p.symbol=$1 AND (i.trust_buy IS NULL OR i.trust_sell IS NULL OR s.issued IS NULL OR b.symbol IS NULL)
 ORDER BY p.date DESC LIMIT 200`, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows, "basis": "以已取得的個股行情日核對，最多顯示最近 200 筆缺口；尚無行情的日期未在本表驗證。僅原始成交股數、金額及筆數皆為零時，主力淨買超推導為零，不列為主力缺漏。"})
}
