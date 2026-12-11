package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/store"
)

// DispositionMailSetting is the site's switch of the evening mail about the
// members' watchlist stocks; off until a dry run was looked at.
const DispositionMailSetting = "disposition-mail-enabled"

// dispositionDay answers the 處置股 page of a business day: the stocks under
// disposition that day or from the next, the stocks one counted attention
// away from it with what the next day would need, and how often each level
// was followed by a disposition the next business day since the history
// starts. Without a date, the latest computed day.
func (s *Server) dispositionDay(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	uid := user(r).ID
	day := r.URL.Query().Get("date")
	if day != "" {
		if _, err := time.Parse(time.DateOnly, day); err != nil {
			fail(w, 400, "日期格式錯誤")
			return
		}
	}
	// The business day on or before the asked one that has been computed.
	var computed *time.Time
	err := s.S.DB.QueryRow(ctx, `SELECT date::text,computed_at FROM disposition_watch_days
 WHERE date<=COALESCE(NULLIF($1,'')::date,$2::date) ORDER BY date DESC LIMIT 1`, day, store.TaipeiNow().Format(time.DateOnly)).Scan(&day, &computed)
	if errors.Is(err, pgx.ErrNoRows) {
		write(w, 200, map[string]any{"date": nil, "active": []any{}, "watch": []any{}, "levels": []any{}, "message": "處置股資料還在匯入，請稍後再看"})
		return
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	// market_calendar holds the holiday schedule ahead; calendar only the
	// days already traded.
	var next *string
	s.S.DB.QueryRow(ctx, `SELECT min(date)::text FROM market_calendar WHERE is_open AND date>$1::date`, day).Scan(&next)

	type active struct {
		Symbol       string `json:"symbol"`
		Name         string `json:"name"`
		Market       string `json:"market"`
		Announced    string `json:"announced_on"`
		Condition    string `json:"condition"`
		Measure      string `json:"measure"`
		Start        string `json:"start"`
		End          string `json:"end"`
		Repeat       bool   `json:"repeat"`
		DayTrade     bool   `json:"day_trade"`
		MatchMinutes int    `json:"match_minutes"`
		Prepay       string `json:"prepay"`
		StartsNext   bool   `json:"starts_next"`
		Remaining    int    `json:"remaining"`
		Watched      bool   `json:"watched"`
	}
	rows, err := s.S.DB.Query(ctx, `SELECT d.symbol,COALESCE(i.name,d.name),d.market,d.announced_on::text,d.condition,d.measure,d.period_start::text,d.period_end::text,
 d.repeat,d.day_trade,d.match_minutes,d.prepay,d.period_start>$1::date,
 (SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date BETWEEN GREATEST($1::date,d.period_start) AND d.period_end)::int,
 EXISTS(SELECT 1 FROM watchlists x WHERE x.user_id=$2 AND x.symbol=d.symbol) OR EXISTS(SELECT 1 FROM watchlist_group_members x WHERE x.user_id=$2 AND x.symbol=d.symbol)
 FROM exchange_dispositions d JOIN instruments i ON i.symbol=d.symbol AND i.kind IN ('stock','etf')
 WHERE d.announced_on<=$1::date AND d.period_end>=$1::date AND d.condition NOT LIKE '%公司債%'
 ORDER BY d.period_start>$1::date DESC,d.period_end,d.symbol`, day, uid)
	if err != nil {
		s.dbError(w, err)
		return
	}
	actives := []active{}
	for rows.Next() {
		var a active
		if err = rows.Scan(&a.Symbol, &a.Name, &a.Market, &a.Announced, &a.Condition, &a.Measure, &a.Start, &a.End, &a.Repeat, &a.DayTrade,
			&a.MatchMinutes, &a.Prepay, &a.StartsNext, &a.Remaining, &a.Watched); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		actives = append(actives, a)
	}
	rows.Close()

	type watch struct {
		Symbol     string          `json:"symbol"`
		Name       string          `json:"name"`
		Market     string          `json:"market"`
		Routes     []string        `json:"routes"`
		NeedsFirst bool            `json:"needs_first"`
		Official   bool            `json:"official"`
		Situation  string          `json:"situation"`
		Level      string          `json:"level"`
		Distance   *float64        `json:"distance"`
		Thresholds json.RawMessage `json:"thresholds"`
		Evidence   json.RawMessage `json:"evidence"`
		Watched    bool            `json:"watched"`
		Last       *string         `json:"last_attention"`
		LastText   *string         `json:"last_description"`
		Disposed   bool            `json:"disposed_next"`
	}
	rows, err = s.S.DB.Query(ctx, `SELECT w.symbol,COALESCE(i.name,w.name),w.market,w.routes,w.needs_first,w.official,w.situation,w.level,w.distance,w.thresholds,w.evidence,
 EXISTS(SELECT 1 FROM watchlists x WHERE x.user_id=$2 AND x.symbol=w.symbol) OR EXISTS(SELECT 1 FROM watchlist_group_members x WHERE x.user_id=$2 AND x.symbol=w.symbol),
 a.date::text,a.description,
 EXISTS(SELECT 1 FROM exchange_dispositions d WHERE d.symbol=w.symbol AND d.announced_on=$3::date AND d.condition NOT LIKE '%公司債%')
 FROM disposition_watch w LEFT JOIN instruments i ON i.symbol=w.symbol
 LEFT JOIN LATERAL(SELECT date,description FROM exchange_attention a WHERE a.symbol=w.symbol AND a.date<=w.date ORDER BY a.date DESC LIMIT 1) a ON true
 WHERE w.date=$1::date
 ORDER BY array_position(ARRAY['高','中','低'],w.level),w.distance NULLS LAST,w.symbol`, day, uid, next)
	if err != nil {
		s.dbError(w, err)
		return
	}
	watches := []watch{}
	for rows.Next() {
		var x watch
		if err = rows.Scan(&x.Symbol, &x.Name, &x.Market, &x.Routes, &x.NeedsFirst, &x.Official, &x.Situation, &x.Level, &x.Distance,
			&x.Thresholds, &x.Evidence, &x.Watched, &x.Last, &x.LastText, &x.Disposed); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		watches = append(watches, x)
	}
	rows.Close()

	// Each level's history: the days before the latest computed one, and
	// whether the stock was announced for disposition the next business day.
	type level struct {
		Level string `json:"level"`
		Cases int    `json:"cases"`
		Hits  int    `json:"hits"`
	}
	levels := []level{}
	var from, to *string
	rows, err = s.S.DB.Query(ctx, `WITH w AS(
 SELECT w.date,w.symbol,w.level,(SELECT min(c.date) FROM market_calendar c WHERE c.is_open AND c.date>w.date) next
 FROM disposition_watch w WHERE w.date<(SELECT max(date) FROM disposition_watch_days))
SELECT level,count(*)::int,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM exchange_dispositions d WHERE d.symbol=w.symbol AND d.announced_on=w.next
 AND d.condition NOT LIKE '%公司債%'))::int,min(date)::text,max(date)::text
 FROM w WHERE next IS NOT NULL GROUP BY level ORDER BY array_position(ARRAY['高','中','低'],level)`)
	if err != nil {
		s.dbError(w, err)
		return
	}
	for rows.Next() {
		var l level
		var f, t string
		if err = rows.Scan(&l.Level, &l.Cases, &l.Hits, &f, &t); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		if from == nil || f < *from {
			from = &f
		}
		if to == nil || t > *to {
			to = &t
		}
		levels = append(levels, l)
	}
	rows.Close()

	type imported struct {
		Market   string     `json:"market"`
		Kind     string     `json:"kind"`
		Date     string     `json:"date"`
		Imported *time.Time `json:"imported_at"`
		Error    *string    `json:"error"`
	}
	imports := []imported{}
	rows, err = s.S.DB.Query(ctx, `SELECT DISTINCT ON (market,kind) market,kind,start_date::text,imported_at,error FROM exchange_notice_imports
 WHERE start_date=end_date AND start_date<=$1::date ORDER BY market,kind,start_date DESC`, day)
	if err != nil {
		s.dbError(w, err)
		return
	}
	for rows.Next() {
		var x imported
		if err = rows.Scan(&x.Market, &x.Kind, &x.Date, &x.Imported, &x.Error); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		imports = append(imports, x)
	}
	rows.Close()
	var mine, site bool
	s.S.DB.QueryRow(ctx, `SELECT COALESCE((SELECT enabled FROM user_disposition_mail WHERE user_id=$1),true),
 COALESCE((SELECT value='true'::jsonb FROM settings WHERE key=$2),false)`, uid, DispositionMailSetting).Scan(&mine, &site)
	write(w, 200, map[string]any{"date": day, "next": next, "computed_at": computed, "active": actives, "watch": watches,
		"levels": levels, "history_from": from, "history_to": to, "imports": imports,
		"mail": map[string]bool{"enabled": mine, "site": site}})
}

// dispositionMailPreference reads or sets the member's evening mail about
// their watchlist stocks (on unless turned off).
func (s *Server) dispositionMailPreference(w http.ResponseWriter, r *http.Request) {
	uid := user(r).ID
	if r.Method == "PUT" {
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if !decode(w, r, &body) {
			return
		}
		if body.Enabled == nil {
			fail(w, 400, "請指定是否寄信")
			return
		}
		if _, err := s.S.DB.Exec(r.Context(), `INSERT INTO user_disposition_mail(user_id,enabled) VALUES($1,$2)
 ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,updated_at=now()`, uid, *body.Enabled); err != nil {
			s.dbError(w, err)
			return
		}
	}
	var enabled bool
	if err := s.S.DB.QueryRow(r.Context(), `SELECT COALESCE((SELECT enabled FROM user_disposition_mail WHERE user_id=$1),true)`, uid).Scan(&enabled); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]bool{"enabled": enabled})
}
