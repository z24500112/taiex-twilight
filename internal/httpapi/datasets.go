package httpapi

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/jobs"
	"twstock/internal/provider"
	"twstock/internal/realtime"
	"twstock/internal/store"
)

func (s *Server) datasets(w http.ResponseWriter, r *http.Request) {
	var verified bool
	var capabilities []byte
	if e := s.S.DB.QueryRow(r.Context(), `SELECT sponsor_verified,capabilities FROM providers WHERE id='finmind'`).Scan(&verified, &capabilities); e != nil {
		s.dbError(w, e)
		return
	}
	var caps any
	json.Unmarshal(capabilities, &caps)
	if !user(r).admin() {
		caps = map[string]any{}
	}
	write(w, 200, map[string]any{"items": provider.Catalog, "schedules": provider.ReleaseSchedules(), "sponsor_verified": verified, "capabilities": caps, "documentation_date": "2026-11-04"})
}
func (s *Server) instrumentDatasets(w http.ResponseWriter, r *http.Request) {
	symbol := r.PathValue("symbol")
	var kind string
	if e := s.S.DB.QueryRow(r.Context(), "SELECT kind FROM instruments WHERE symbol=$1", symbol).Scan(&kind); e != nil {
		fail(w, 404, "找不到標的")
		return
	}
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('dataset',dataset,'from',min(date),'to',max(date),'rows',count(*),'fetched_at',max(fetched_at)) FROM dataset_records WHERE symbol=$1 OR symbol='' GROUP BY dataset`, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	branchCoverage, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('dataset','TaiwanStockTradingDailyReport','from',min(date),'to',max(date),'rows',sum(row_count),'fetched_at',max(fetched_at)) FROM effective_broker_branch_days WHERE symbol=$1 AND row_count>0 HAVING count(*)>0`, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	if len(branchCoverage) > 0 {
		filtered := []map[string]any{}
		for _, row := range rows {
			if row["dataset"] != "TaiwanStockTradingDailyReport" {
				filtered = append(filtered, row)
			}
		}
		rows = append(filtered, branchCoverage...)
	}
	coverage, e := s.S.JSON(r.Context(), `SELECT to_jsonb(c) FROM coverage c WHERE symbol=$1 ORDER BY checked_at DESC LIMIT 100`, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": rows, "coverage": coverage, "kind": kind})
}
func (s *Server) stockData(w http.ResponseWriter, r *http.Request) {
	d, ok := provider.Lookup(r.PathValue("dataset"))
	if !ok {
		fail(w, 404, "資料集不在允許清單")
		return
	}
	symbol := r.PathValue("symbol")
	var kind string
	if e := s.S.DB.QueryRow(r.Context(), "SELECT kind FROM instruments WHERE symbol=$1", symbol).Scan(&kind); e != nil {
		fail(w, 404, "找不到標的")
		return
	}
	reverse := r.URL.Query().Get("held_by") == "1" && d.ID == "TaiwanStockActiveETFHolding"
	if !d.Applicable(kind) && !reverse {
		write(w, 200, map[string]any{"items": []any{}, "total": 0, "status": "not_applicable", "dataset": d})
		return
	}
	q := r.URL.Query()
	end := q.Get("end")
	if end == "" {
		end = store.TaipeiNow().Format("2006-01-02")
	}
	start := q.Get("start")
	if start == "" {
		start = store.TaipeiNow().AddDate(-5, 0, 0).Format("2006-01-02")
	}
	if !analysis.ValidDate(start) || !analysis.ValidDate(end) || start > end {
		fail(w, 400, "日期區間不正確")
		return
	}
	page, size := boundedInt(q.Get("page"), 1, 1, 100000), boundedInt(q.Get("page_size"), 50, 1, 500)
	broker := q.Get("broker")
	if d.ID == "TaiwanStockTradingDailyReport" && s.archivedBranchData(w, r, d, symbol, start, end, broker, page, size) {
		return
	}
	symbolFilter := "(symbol=$2 OR symbol='')"
	if d.MarketWide {
		symbolFilter = "($2::text IS NOT NULL)"
	}
	if reverse {
		symbolFilter = "payload->>'component_stock_id'=$2"
	}
	where := `dataset=$1 AND ` + symbolFilter + ` AND date BETWEEN $3 AND $4 AND ($5='' OR payload->>'securities_trader_id'=$5)`
	if d.Frequency == "master" && q.Get("view") == "summary" {
		where = `dataset=$1 AND ` + symbolFilter + ` AND $3::date IS NOT NULL AND date=(SELECT max(date) FROM dataset_records WHERE dataset=$1 AND ` + symbolFilter + ` AND date<=$4) AND ($5='' OR payload->>'securities_trader_id'=$5)`
	}
	from := "dataset_records"
	if d.Core != "" {
		// Core raw storage also contains exchange evidence in a different object
		// schema. Only this provider's arrays match the dataset's display contract.
		from = `(SELECT d.* FROM dataset_records d WHERE NOT EXISTS(SELECT 1 FROM raw_data latest WHERE latest.source='finmind' AND latest.dataset='` + d.Core + `' AND latest.symbol=d.symbol AND latest.date=d.date AND jsonb_typeof(latest.payload)='array' AND latest.fetched_at>d.fetched_at) UNION ALL SELECT $1::text AS dataset,r.symbol,r.date,'raw:'||p.ordinality AS record_key,p.payload,r.revision,r.fetched_at FROM raw_data r CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.payload)='array' THEN r.payload ELSE '[]'::jsonb END) WITH ORDINALITY p(payload,ordinality) WHERE r.source='finmind' AND r.dataset='` + d.Core + `' AND r.symbol=$2 AND r.date BETWEEN $3 AND $4 AND NOT EXISTS(SELECT 1 FROM dataset_records x WHERE x.dataset=$1 AND x.symbol=r.symbol AND x.date=r.date AND x.fetched_at>=r.fetched_at)) records`
	}
	if q.Get("view") == "summary" {
		s.stockDataSummary(w, r, d, symbol, start, end, broker, from, where)
		return
	}
	var total int
	if e := s.S.DB.QueryRow(r.Context(), "SELECT count(*) FROM "+from+" WHERE "+where, d.ID, symbol, start, end, broker).Scan(&total); e != nil {
		s.dbError(w, e)
		return
	}
	pages := max(1, (total+size-1)/size)
	page = min(page, pages)
	rows, e := s.S.JSON(r.Context(), `SELECT payload || jsonb_build_object('_date',date,'_revision',revision,'_fetched_at',fetched_at,'_source','FinMind') FROM `+from+` WHERE `+where+` ORDER BY date DESC,record_key LIMIT $6 OFFSET $7`, d.ID, symbol, start, end, broker, size, (page-1)*size)
	if e != nil {
		s.dbError(w, e)
		return
	}
	status := "available"
	if total == 0 {
		status = "not_loaded"
	}
	var caps []byte
	s.S.DB.QueryRow(r.Context(), "SELECT capabilities FROM providers WHERE id='finmind'").Scan(&caps)
	var capMap map[string]any
	json.Unmarshal(caps, &capMap)
	if !user(r).admin() {
		capMap = map[string]any{}
	}
	ranking := []map[string]any{}
	if d.ID == "TaiwanStockTradingDailyReport" {
		ranking, _ = s.S.JSON(r.Context(), `SELECT jsonb_build_object('id',payload->>'securities_trader_id','name',max(payload->>'securities_trader'),'buy',sum((payload->>'buy')::numeric),'sell',sum((payload->>'sell')::numeric),'net',sum((payload->>'buy')::numeric-(payload->>'sell')::numeric)) FROM dataset_records WHERE `+where+` GROUP BY payload->>'securities_trader_id' ORDER BY sum((payload->>'buy')::numeric-(payload->>'sell')::numeric) DESC`, d.ID, symbol, start, end, broker)
	}
	write(w, 200, map[string]any{"items": rows, "total": total, "page": page, "page_size": size, "total_pages": pages, "status": status, "dataset": d, "capability": capMap[d.ID], "ranking": ranking})
}

// Stored snapshots remain available for provenance; live views only expose
// quotes whose exchange timestamp and trading date belong to today in Taipei.
func currentQuoteRows(rows []map[string]any, date string) ([]map[string]any, int) {
	items := []map[string]any{}
	for _, row := range rows {
		stamp, err := realtime.ParseTime(provider.S(row, "source_time"))
		if provider.S(row, "trading_date") == date && err == nil && stamp.In(realtime.Taipei).Format("2006-01-02") == date {
			items = append(items, row)
		}
	}
	return items, len(rows) - len(items)
}

// marketSession tells the stock page whether TWSE's regular session is under
// way, so that it opens on today's minute candles while the market trades.
func (s *Server) marketSession(w http.ResponseWriter, r *http.Request) {
	now := store.TaipeiNow()
	open, err := s.S.RegularSessionOpen(r.Context(), now)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"open": open, "date": now.Format("2006-01-02"), "server_time": now})
}

func (s *Server) realtimeStatus(w http.ResponseWriter, r *http.Request) {
	now := store.TaipeiNow()
	date := now.Format("2006-01-02")
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('enabled',enabled,'realtime_enabled',realtime_enabled,'sponsor_verified',sponsor_verified,'configured',encrypted_token<>'','limit',requests_per_hour,'official_limit',official_limit,'capabilities',capabilities) FROM providers WHERE id='finmind'`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	state, _ := s.S.JSON(r.Context(), `SELECT value || jsonb_build_object('updated_at',updated_at) FROM realtime_state WHERE id='collector'`)
	budget, _ := s.S.JSON(r.Context(), `SELECT jsonb_build_object('used',used,'hour',hour,'blocked_until',blocked_until) FROM provider_budget WHERE id='finmind'`)
	meta, _ := s.S.JSON(r.Context(), `SELECT jsonb_build_object('last_success_at',max(fetched_at),'latest_date',max(trading_date),'count',count(*) FILTER(WHERE trading_date=$1::date AND (source_time AT TIME ZONE 'Asia/Taipei')::date=$1::date),'stored_count',count(*),'excluded_count',count(*) FILTER(WHERE trading_date<>$1::date OR (source_time AT TIME ZONE 'Asia/Taipei')::date<>$1::date)) FROM realtime_quotes`, date)
	result := rows[0]
	result["state"] = "pending_subscription"
	result["message"] = "待 Sponsor 連線驗證"
	if len(state) > 0 {
		for k, v := range state[0] {
			result[k] = v
		}
	}
	result["budget"] = budget
	result["quotes"] = meta
	result["server_time"] = now
	result["date"] = date
	result["retention_days"] = 90
	feeds, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('feed',feed,'last_success_at',last_success_at,'outage_start',outage_start,'next_retry',next_retry) FROM intraday_feed_state ORDER BY feed`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	result["collectors"] = feeds
	if !user(r).admin() {
		safe := map[string]any{}
		for _, k := range []string{"state", "quotes", "server_time", "date", "retention_days", "updated_at", "last_success_at", "collectors"} {
			safe[k] = result[k]
		}
		safe["message"] = "行情收集狀態"
		result = safe
	}
	write(w, 200, result)
}
func (s *Server) realtimeQuotes(w http.ResponseWriter, r *http.Request) {
	now := store.TaipeiNow()
	date := now.Format("2006-01-02")
	symbols := []string{}
	if q := r.URL.Query().Get("symbols"); q != "" {
		symbols = strings.Split(q, ",")
	}
	if len(symbols) > 10000 {
		fail(w, 400, "標的過多")
		return
	}
	rows, e := s.S.JSON(r.Context(), `SELECT q.payload || jsonb_build_object('trading_date',q.trading_date,'source_time',q.source_time,'fetched_at',q.fetched_at,'watched',EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=q.symbol AND w.user_id=$1)) FROM realtime_quotes q WHERE (cardinality($2::text[])=0 OR q.symbol=ANY($2::text[])) ORDER BY q.symbol`, user(r).ID, symbols)
	if e != nil {
		s.dbError(w, e)
		return
	}
	items, excluded := currentQuoteRows(rows, date)
	write(w, 200, map[string]any{"items": items, "date": date, "excluded_count": excluded, "server_time": now, "volume_unit": "shares", "change_rate_unit": "percentage_points"})
}

// Resolve the requested trading date using the same official-day precedence as the chart.
func (s *Server) candleDate(w http.ResponseWriter, r *http.Request) {
	date := r.URL.Query().Get("date")
	if !analysis.ValidDate(date) {
		fail(w, 400, "日期無效")
		return
	}
	var resolved, first *string
	err := s.S.DB.QueryRow(r.Context(), `WITH days AS (
      SELECT date FROM official_minutes WHERE symbol=$1 AND ($3 OR session='regular') AND close>0
      UNION ALL SELECT m.date FROM sampled_minutes m WHERE symbol=$1 AND ($3 OR session='regular') AND close>0 AND NOT missing
        AND NOT EXISTS (SELECT 1 FROM official_minute_days d WHERE d.symbol=m.symbol AND d.date=m.date)
    ) SELECT (max(date) FILTER(WHERE date<=$2::date))::text,min(date)::text FROM days`,
		r.PathValue("symbol"), date, r.URL.Query().Get("afterhours") == "true").Scan(&resolved, &first)
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"date": resolved, "first": first})
}

func (s *Server) realtimeCandles(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	symbol := r.PathValue("symbol")
	date := q.Get("date")
	if date == "" {
		date = store.TaipeiNow().Format("2006-01-02")
	}
	interval := 1
	if q.Get("interval") != "" {
		interval, _ = strconv.Atoi(q.Get("interval"))
	}
	if !analysis.ValidDate(date) || !realtime.ValidInterval(interval) {
		fail(w, 400, "日期或分鐘週期不正確；支援 1、5、10、15、30、60 分")
		return
	}
	day, _ := time.Parse("2006-01-02", date)
	start := day.AddDate(0, 0, -90).Format("2006-01-02")
	// Independent volume evidence and the chosen day file must share a snapshot.
	// Sampled prices and volume deltas are never spliced into official candles.
	sql := `WITH evidence AS MATERIALIZED (
 SELECT date,stock_continuous_verified_until(symbol,date) AS verified_until
 FROM official_minute_days WHERE symbol=$1 AND date BETWEEN $2 AND $3
 )
 SELECT m.minute,m.session,m.open,m.high,m.low,m.close,m.volume,NULL::numeric,false,m.revision,0,'official',m.date::text,e.verified_until
 FROM official_minutes m LEFT JOIN evidence e ON e.date=m.date WHERE m.symbol=$1 AND m.date BETWEEN $2 AND $3
 UNION ALL SELECT minute,session,open,high,low,close,volume,average,missing,revision,observations,'sampled',date::text,NULL::timestamptz FROM sampled_minutes m WHERE symbol=$1 AND date BETWEEN $2 AND $3 AND NOT EXISTS(SELECT 1 FROM official_minute_days d WHERE d.symbol=m.symbol AND d.date=m.date) ORDER BY 1`
	rows, e := s.S.DB.Query(r.Context(), sql, symbol, start, date)
	if e != nil {
		s.dbError(w, e)
		return
	}
	bars := []realtime.Bar{}
	for rows.Next() {
		var b realtime.Bar
		if e = rows.Scan(&b.Start, &b.Session, &b.Open, &b.High, &b.Low, &b.Close, &b.Volume, &b.Average, &b.Missing, &b.Revision, &b.Observations, &b.Source, &b.Date, &b.VerifiedUntil); e != nil {
			break
		}
		bars = append(bars, b)
	}
	rows.Close()
	if e == nil {
		e = rows.Err()
	}
	if e != nil {
		s.dbError(w, e)
		return
	}
	var market string
	s.S.DB.QueryRow(r.Context(), `SELECT COALESCE((SELECT market FROM market_periods WHERE symbol=$1 AND from_date<=$2 AND (to_date IS NULL OR to_date>=$2) ORDER BY from_date DESC LIMIT 1),(SELECT market FROM instruments WHERE symbol=$1),'twse')`, symbol, date).Scan(&market)
	calendar, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('date',date) FROM (SELECT date FROM calendar WHERE is_open AND date BETWEEN $1 AND $2 UNION SELECT date FROM prices WHERE symbol=$3 AND date BETWEEN $1 AND $2)d ORDER BY date`, start, date, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	tradingDates := []string{}
	for _, d := range calendar {
		tradingDates = append(tradingDates, d["date"].(string))
	}
	now := time.Now()
	var aggregated []realtime.Bar
	if q.Get("include_closing_auction") == "false" {
		periods, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('market',market,'from',from_date,'to',COALESCE(to_date,$3::date)) FROM market_periods
 WHERE symbol=$1 AND from_date<=$3 AND (to_date IS NULL OR to_date>=$2) ORDER BY from_date DESC`, symbol, start, date)
		if e != nil {
			s.dbError(w, e)
			return
		}
		marketAt := func(day string) string {
			for _, period := range periods {
				if provider.S(period, "from") <= day && day <= provider.S(period, "to") {
					return provider.S(period, "market")
				}
			}
			return market
		}
		aggregated = realtime.AggregateContinuousMarket(bars, interval, now, marketAt, tradingDates)
	} else {
		aggregated = realtime.AggregateMarket(bars, interval, now, market)
		realtime.MarkHistoryGaps(aggregated, tradingDates, market)
	}
	source := "none"
	for _, b := range aggregated {
		if b.Date == date {
			source = b.Source
		}
	}
	count := 0
	for _, b := range aggregated {
		if b.Date == date {
			count++
		}
	}
	recovery, e := s.S.Recoveries(r.Context(), "stock", symbol, "", start, date, user(r).admin())
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"items": aggregated, "recovery": recovery, "date": date, "interval": interval, "source": source, "day_count": count, "volume_unit": "shares", "sample_note": "盤中 OHLC 為十秒快照採樣；成交量為累積差額估算，非完整逐筆。", "server_time": now})
}
func (s *Server) realtimeInterest(w http.ResponseWriter, r *http.Request) {
	symbol := r.PathValue("symbol")
	var exists bool
	s.S.DB.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1 FROM instruments WHERE symbol=$1 AND kind IN ('stock','etf'))", symbol).Scan(&exists)
	if !exists {
		fail(w, 404, "找不到標的")
		return
	}
	_, e := s.S.DB.Exec(r.Context(), `INSERT INTO intraday_interest(symbol,date) VALUES($1,$2) ON CONFLICT DO NOTHING`, symbol, store.TaipeiNow().Format("2006-01-02"))
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 200, map[string]any{"ok": true})
}
func (s *Server) realtimeHeatmap(w http.ResponseWriter, r *http.Request) {
	now := store.TaipeiNow()
	date := now.Format("2006-01-02")
	q := r.URL.Query()
	market, kind := q.Get("market"), q.Get("kind")
	if market == "" {
		market = "listed"
	}
	if kind == "" {
		kind = "stock"
	}
	basis := q.Get("basis")
	if basis == "" {
		basis = "amount"
	}
	if basis != "amount" && basis != "market_value" {
		fail(w, 400, "未知面積依據")
		return
	}
	rows, e := s.S.JSON(r.Context(), `SELECT q.payload || jsonb_build_object('industry',i.industry,'trading_date',q.trading_date,'source_time',q.source_time,'fetched_at',q.fetched_at,'market_value',mv.payload->'market_value','market_value_date',mv.date,'watched',EXISTS(SELECT 1 FROM watchlists w WHERE w.symbol=q.symbol AND w.user_id=$1)) FROM realtime_quotes q JOIN instruments i USING(symbol) LEFT JOIN LATERAL(SELECT payload,date FROM dataset_records WHERE dataset='TaiwanStockMarketValue' AND symbol=q.symbol AND date<=q.trading_date ORDER BY date DESC LIMIT 1) mv ON true WHERE ($2='all' OR i.kind=$2) AND ($3='all' OR ($3='listed' AND i.market IN ('twse','tpex')) OR i.market=$3) ORDER BY q.symbol`, user(r).ID, kind, market)
	if e != nil {
		s.dbError(w, e)
		return
	}
	rows, excluded := currentQuoteRows(rows, date)
	items := []map[string]any{}
	industries := map[string]int{}
	missing := 0
	for _, r := range rows {
		industry := provider.S(r, "industry")
		if industry == "" {
			industry = "未分類"
			r["industry"] = industry
		}
		industries[industry]++
		if q.Get("watch") == "1" && r["watched"] != true {
			continue
		}
		if ind := q.Get("industry"); ind != "" && provider.S(r, "industry") != ind {
			continue
		}
		if search := strings.ToLower(q.Get("q")); search != "" && !strings.Contains(strings.ToLower(provider.S(r, "symbol")+provider.S(r, "name")), search) {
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
		items = append(items, r)
	}
	sort.Slice(items, func(i, j int) bool { return *provider.N(items[i], "value") > *provider.N(items[j], "value") })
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
	industryList := []map[string]any{}
	names := []string{}
	for name := range industries {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		industryList = append(industryList, map[string]any{"name": name, "count": industries[name]})
	}
	write(w, 200, map[string]any{"items": items, "missing": missing, "excluded_count": excluded, "industries": industryList, "date": date, "basis": basis, "server_time": now})
}

func (s *Server) queueDatasetJob(w http.ResponseWriter, r *http.Request, p jobs.Params) {
	if len(p.Datasets) == 0 || len(p.Datasets) > len(provider.Catalog) {
		fail(w, 400, "請選擇資料集")
		return
	}
	if p.Start == "" || p.End == "" {
		fail(w, 400, "請指定補抓日期")
		return
	}
	a, _ := time.Parse("2006-01-02", p.Start)
	b, _ := time.Parse("2006-01-02", p.End)
	if p.End > store.TaipeiNow().Format("2006-01-02") {
		fail(w, 400, "不能補抓未來日期")
		return
	}
	for _, id := range p.Datasets {
		d, ok := provider.Lookup(id)
		if !ok {
			fail(w, 400, "未知資料集")
			return
		}
		if d.OnDemand && (len(p.Symbols) == 0 || len(p.Symbols) > 20 || b.Sub(a) > 31*24*time.Hour) {
			fail(w, 400, "大量明細每次最多 20 檔、31 天，請分批查詢")
			return
		}
		if d.Endpoint == "taiwan_stock_trading_daily_report_secid_agg" && p.Broker == "" {
			fail(w, 400, "請輸入券商分點代號")
			return
		}
	}
	if len(p.Broker) > 32 {
		fail(w, 400, "分點代號過長")
		return
	}
	uid := user(r).ID
	id, e := jobs.QueueDatasets(r.Context(), s.S, p, &uid)
	if e != nil {
		s.dbError(w, e)
		return
	}
	write(w, 202, jobResult(id))
}
