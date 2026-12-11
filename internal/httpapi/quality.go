package httpapi

import (
	"encoding/json"
	"net/http"
	"time"
	"twstock/internal/analysis"
	"twstock/internal/quality"
)

func (s *Server) qualityDate(w http.ResponseWriter, r *http.Request) (string, bool) {
	d := r.URL.Query().Get("date")
	if d != "" && !analysis.ValidDate(d) {
		fail(w, 400, "日期格式需為 YYYY-MM-DD")
		return "", false
	}
	if d == "" {
		var e error
		d, e = quality.Latest(r.Context(), s.S)
		if e != nil {
			s.dbError(w, e)
			return "", false
		}
	}
	return d, true
}
func (s *Server) qualityIssues(w http.ResponseWriter, r *http.Request) {
	date, ok := s.qualityDate(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	category := q.Get("category")
	switch category {
	case "", "resolved", "new_listing", "suspended", "terminated", "unresolved", "pending_recalculation":
	default:
		fail(w, 400, "未知缺漏分類")
		return
	}
	page, size := boundedInt(q.Get("page"), 1, 1, 100000), boundedInt(q.Get("page_size"), 50, 1, 200)
	args := []any{date, q.Get("q"), q.Get("market"), category, size, (page - 1) * size}
	const base = `WITH latest AS(SELECT DISTINCT ON(c.symbol) c.*,i.name,i.market FROM quality_checks c JOIN instruments i USING(symbol) JOIN quality_cases qc USING(symbol)
 WHERE c.date>=qc.first_date AND c.date=NULLIF($1,'')::date AND ($2='' OR c.symbol ILIKE '%'||$2||'%' OR i.name ILIKE '%'||$2||'%') AND ($3='' OR i.market=$3)
 ORDER BY c.symbol,c.id DESC)`
	summary, e := s.S.JSON(r.Context(), base+` SELECT jsonb_build_object('category',category,'count',count(*)) FROM latest GROUP BY category`, args[:3]...)
	if e != nil {
		s.dbError(w, e)
		return
	}
	var total int
	for _, v := range summary {
		if category == "" || v["category"] == category {
			total += int(v["count"].(float64))
		}
	}
	pages := (total + size - 1) / size
	if pages > 0 && page > pages {
		page = pages
		args[5] = (page - 1) * size
	}
	items, e := s.S.JSON(r.Context(), base+` SELECT result||jsonb_build_object('id',id,'symbol',symbol,'name',name,'market',market,'checked_at',checked_at) FROM latest
 WHERE ($4='' OR category=$4) ORDER BY CASE category WHEN 'unresolved' THEN 0 WHEN 'pending_recalculation' THEN 1 WHEN 'suspended' THEN 2 WHEN 'new_listing' THEN 3 WHEN 'terminated' THEN 4 ELSE 5 END,symbol LIMIT $5 OFFSET $6`, args...)
	if e != nil {
		s.dbError(w, e)
		return
	}
	sources, e := s.S.JSON(r.Context(), `SELECT to_jsonb(q) FROM quality_sources q ORDER BY id`)
	if e != nil {
		s.dbError(w, e)
		return
	}
	var checked *time.Time
	s.S.DB.QueryRow(r.Context(), `SELECT max(checked_at) FROM quality_checks WHERE date=NULLIF($1,'')::date`, date).Scan(&checked)
	write(w, 200, map[string]any{"items": items, "summary": summary, "total": total, "page": page, "page_size": size, "total_pages": pages, "date": date, "checked_at": checked, "sources": sources, "scope": "主10／主20的20個市場交易日窗口；已補齊僅計曾有缺口的標的，不代表全部歷史及SOP欄位完整。"})
}
func (s *Server) qualityIssue(w http.ResponseWriter, r *http.Request) {
	date, ok := s.qualityDate(w, r)
	if !ok {
		return
	}
	symbol := r.PathValue("symbol")
	rows, e := s.S.JSON(r.Context(), `SELECT result||jsonb_build_object('checked_at',checked_at,'id',id) FROM quality_checks WHERE symbol=$1 AND date>=(SELECT first_date FROM quality_cases WHERE symbol=$1) AND date=NULLIF($2,'')::date ORDER BY id DESC LIMIT 1`, symbol, date)
	if e != nil {
		s.dbError(w, e)
		return
	}
	history, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('date',date,'category',category,'checked_at',checked_at,'reason',result->'reason','revision',result->'revision') FROM quality_checks WHERE symbol=$1 AND date>=(SELECT first_date FROM quality_cases WHERE symbol=$1) AND date<=NULLIF($2,'')::date ORDER BY checked_at DESC,id DESC LIMIT 50`, symbol, date)
	if e != nil {
		s.dbError(w, e)
		return
	}
	events, e := s.S.JSON(r.Context(), `SELECT to_jsonb(ev) FROM instrument_events ev WHERE symbol=$1 ORDER BY start_date DESC NULLS LAST`, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	var issue any
	if len(rows) > 0 {
		issue = rows[0]
	}
	seed, e := s.S.JSON(r.Context(), `SELECT seed_evidence FROM quality_cases WHERE symbol=$1 AND seed_evidence<>'{}'`, symbol)
	if e != nil {
		s.dbError(w, e)
		return
	}
	var original any
	if len(seed) > 0 {
		original = seed[0]
	}
	write(w, 200, map[string]any{"issue": issue, "history": history, "events": events, "seed": original, "date": date, "symbol": symbol})
}
func (s *Server) indicators(w http.ResponseWriter, r *http.Request) {
	date, ok := s.qualityDate(w, r)
	if !ok {
		return
	}
	rows, e := s.S.JSON(r.Context(), `WITH dates AS(SELECT date FROM (SELECT date FROM calendar WHERE is_open AND date<=NULLIF($2,'')::date
 UNION SELECT date FROM prices WHERE symbol=$1 AND date<=NULLIF($2,'')::date
 UNION SELECT NULLIF($2,'')::date WHERE $3 AND NULLIF($2,'') IS NOT NULL)d ORDER BY date DESC LIMIT 5),
 x AS(SELECT d.date,p.date price_date,i.trust_buy,i.trust_sell,i.foreign_buy,i.foreign_sell,i.source,i.revision FROM dates d LEFT JOIN prices p ON p.symbol=$1 AND p.date=d.date LEFT JOIN institutional i ON i.symbol=$1 AND i.date=p.date),
 totals AS(SELECT count(*) days,CASE WHEN count(trust_buy)=5 AND count(trust_sell)=5 THEN sum(trust_buy-trust_sell) END trust_net,
 CASE WHEN count(foreign_buy)=5 AND count(foreign_sell)=5 THEN sum(foreign_buy-foreign_sell) END foreign_net,
 COALESCE(jsonb_agg(date ORDER BY date) FILTER(WHERE trust_buy IS NULL OR trust_sell IS NULL),'[]') trust_missing,
 COALESCE(jsonb_agg(date ORDER BY date) FILTER(WHERE foreign_buy IS NULL OR foreign_sell IS NULL),'[]') foreign_missing,
 COALESCE(jsonb_agg(DISTINCT source) FILTER(WHERE source IS NOT NULL),'[]') sources,max(revision) revision,min(date) window_from FROM x)
 SELECT jsonb_build_object('symbol',i.symbol,'date',NULLIF($2,'')::date,'kind',i.kind,'days',t.days,'window_from',t.window_from,
 'trust_net_shares',t.trust_net,'foreign_net_shares',t.foreign_net,'issued_shares',sh.issued,'shares_date',sh.date,'shares_source',sh.source,
 'trust_ratio',CASE WHEN i.kind='stock' THEN t.trust_net/nullif(sh.issued,0)::numeric END,
 'foreign_ratio',CASE WHEN i.kind='stock' THEN t.foreign_net/nullif(sh.issued,0)::numeric END,
 'trust_missing',t.trust_missing,'foreign_missing',t.foreign_missing,'sources',t.sources,
 'revision',greatest(COALESCE(t.revision,0),COALESCE(sh.revision,0)),'algorithm','institutional-net-5-v1')
 FROM instruments i CROSS JOIN totals t LEFT JOIN LATERAL(SELECT * FROM shares WHERE symbol=i.symbol AND date<=NULLIF($2,'')::date ORDER BY date DESC LIMIT 1) sh ON true WHERE i.symbol=$1`, r.PathValue("symbol"), date, r.URL.Query().Get("exact") == "true")
	if e != nil {
		s.dbError(w, e)
		return
	}
	if len(rows) == 0 {
		fail(w, 404, "找不到標的")
		return
	}
	write(w, 200, rows[0])
}

type chartPrefs struct {
	VolumePeriod      int     `json:"volumePeriod"`
	ShowVolumeRatio   bool    `json:"showVolumeRatio"`
	ShowHolders       bool    `json:"showHolders"`
	ShowRetail        bool    `json:"showRetail"`
	ShowMarginRatio   bool    `json:"showMarginRatio"`
	ShowMarginHighs   bool    `json:"showMarginHighs"`
	BollPeriod        int     `json:"bollPeriod"`
	BollDeviation     float64 `json:"bollDeviation"`
	SqueezeLookback   int     `json:"squeezeLookback"`
	HornLookback      int     `json:"hornLookback"`
	SqueezePercentile float64 `json:"squeezePercentile"`
	KDPeriod          int     `json:"kdPeriod"`
	KDK               int     `json:"kdK"`
	KDD               int     `json:"kdD"`
	MACDFast          int     `json:"macdFast"`
	MACDSlow          int     `json:"macdSlow"`
	MACDSignal        int     `json:"macdSignal"`
	ShowBoll          bool    `json:"showBoll"`
	ShowBandwidth     bool    `json:"showBandwidth"`
	ShowKD            bool    `json:"showKD"`
	ShowMACD          bool    `json:"showMACD"`
}

func defaultChartPrefs() chartPrefs {
	return chartPrefs{
		VolumePeriod: 20, ShowVolumeRatio: true, ShowHolders: true, ShowRetail: true, ShowMarginRatio: true, ShowMarginHighs: true,
		BollPeriod: 20, BollDeviation: 2, SqueezeLookback: 120, SqueezePercentile: 20, HornLookback: 60,
		KDPeriod: 9, KDK: 3, KDD: 3, MACDFast: 12, MACDSlow: 26, MACDSignal: 9,
		ShowBoll: true, ShowBandwidth: true, ShowKD: true, ShowMACD: true,
	}
}
func validFrame(v string) bool {
	switch v {
	case "day", "1", "5", "10", "15", "30", "60":
		return true
	}
	return false
}
func (s *Server) chartPreferences(w http.ResponseWriter, r *http.Request) {
	if r.Method == "PUT" {
		var body struct {
			Timeframe string     `json:"timeframe"`
			Value     chartPrefs `json:"value"`
		}
		body.Value.HornLookback = defaultChartPrefs().HornLookback
		// A page from before the 散戶持股比例 panel does not send it: keep it on.
		body.Value.ShowRetail = true
		if !decode(w, r, &body) {
			return
		}
		v := body.Value
		if v.HornLookback != 60 && v.HornLookback != 120 {
			fail(w, 400, "喇叭回看請選 60 或 120 根")
			return
		}
		if v.VolumePeriod == 0 {
			v.VolumePeriod = 20
		}
		valid := validFrame(body.Timeframe) && v.BollDeviation > 0 && v.BollDeviation <= 10 && v.SqueezeLookback >= 2 && v.SqueezeLookback <= 2000 && v.SqueezePercentile > 0 && v.SqueezePercentile <= 100 && v.MACDSlow > v.MACDFast
		for _, n := range []int{v.VolumePeriod, v.BollPeriod, v.KDPeriod, v.KDK, v.KDD, v.MACDFast, v.MACDSlow, v.MACDSignal} {
			valid = valid && n >= 1 && n <= 500
		}
		if !valid {
			fail(w, 400, "參數需為有效正數；期數1～500、壓縮窗口2～2000、分位0～100，MACD慢線需大於快線")
			return
		}
		b, _ := json.Marshal(v)
		_, e := s.S.DB.Exec(r.Context(), `INSERT INTO user_chart_preferences(user_id,timeframe,value) VALUES($1,$2,$3) ON CONFLICT(user_id,timeframe) DO UPDATE SET value=excluded.value,updated_at=now()`, user(r).ID, body.Timeframe, b)
		if e != nil {
			s.dbError(w, e)
			return
		}
		write(w, 200, map[string]any{"value": v})
		return
	}
	rows, e := s.S.JSON(r.Context(), `SELECT jsonb_build_object('timeframe',timeframe,'value',jsonb_build_object('hornLookback',$2::int,'showRetail',true) || value) FROM user_chart_preferences WHERE user_id=$1`, user(r).ID, defaultChartPrefs().HornLookback)
	if e != nil {
		s.dbError(w, e)
		return
	}
	values := map[string]any{}
	for _, f := range []string{"day", "1", "5", "10", "15", "30", "60"} {
		values[f] = defaultChartPrefs()
	}
	for _, v := range rows {
		values[v["timeframe"].(string)] = v["value"]
	}
	write(w, 200, map[string]any{"items": values})
}
