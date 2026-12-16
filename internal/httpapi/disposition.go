package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/disposition"
	"twstock/internal/provider"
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
	alg, ok := dispositionVersion(w, r)
	if !ok {
		return
	}
	// The business day on or before the asked one that has been computed.
	var computed *time.Time
	err := s.S.DB.QueryRow(ctx, `SELECT date::text,computed_at FROM disposition_watch_days
 WHERE version=$3 AND date<=COALESCE(NULLIF($1,'')::date,$2::date) ORDER BY date DESC LIMIT 1`, day, store.TaipeiNow().Format(time.DateOnly), alg.ID).Scan(&day, &computed)
	if errors.Is(err, pgx.ErrNoRows) {
		write(w, 200, map[string]any{"date": nil, "active": []any{}, "watch": []any{}, "levels": []any{}, "version": alg.ID, "versions": disposition.Algorithms,
			"default_version": disposition.Default().ID, "message": "處置股資料還在匯入，請稍後再看"})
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
		// Previous is the stock's disposition before this one, with the
		// business days from its announcement to this one's (gap): 29 or
		// fewer make this one a repeat.
		Previous json.RawMessage `json:"previous"`
		// Year counts the stock's dispositions announced in the year to the day.
		Year int `json:"year_count"`
		// Credit is its 融資融券 status (creditSQL).
		Credit json.RawMessage `json:"credit"`
	}
	margin := s.marginDay(ctx, day)
	rows, err := s.S.DB.Query(ctx, `SELECT d.symbol,COALESCE(i.name,d.name),d.market,d.announced_on::text,d.condition,d.measure,d.period_start::text,d.period_end::text,
 d.repeat,d.day_trade,d.match_minutes,d.prepay,d.period_start>$1::date,
 (SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date BETWEEN GREATEST($1::date,d.period_start) AND d.period_end)::int,
 EXISTS(SELECT 1 FROM watchlists x WHERE x.user_id=$2 AND x.symbol=d.symbol) OR EXISTS(SELECT 1 FROM watchlist_group_members x WHERE x.user_id=$2 AND x.symbol=d.symbol),
 (SELECT jsonb_build_object('announced_on',p.announced_on,'start',p.period_start,'end',p.period_end,'condition',p.condition,'repeat',p.repeat,
  'gap',(SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date>p.announced_on AND c.date<=d.announced_on))
  FROM exchange_dispositions p WHERE p.symbol=d.symbol AND p.condition NOT LIKE '%公司債%' AND (p.announced_on,p.period_start)<(d.announced_on,d.period_start)
  ORDER BY p.announced_on DESC,p.period_start DESC LIMIT 1),
 (SELECT count(*) FROM exchange_dispositions y WHERE y.symbol=d.symbol AND y.condition NOT LIKE '%公司債%' AND y.announced_on>$1::date-365 AND y.announced_on<=$1::date)::int,
 `+creditSQL("d.symbol", "$1::date", "$3")+`
 FROM exchange_dispositions d JOIN instruments i ON i.symbol=d.symbol AND i.kind IN ('stock','etf')
 WHERE d.announced_on<=$1::date AND d.period_end>=$1::date AND d.condition NOT LIKE '%公司債%'
 ORDER BY d.period_start>$1::date DESC,d.period_end,d.symbol`, day, uid, margin)
	if err != nil {
		s.dbError(w, err)
		return
	}
	actives := []active{}
	for rows.Next() {
		var a active
		if err = rows.Scan(&a.Symbol, &a.Name, &a.Market, &a.Announced, &a.Condition, &a.Measure, &a.Start, &a.End, &a.Repeat, &a.DayTrade,
			&a.MatchMinutes, &a.Prepay, &a.StartsNext, &a.Remaining, &a.Watched, &a.Previous, &a.Year, &a.Credit); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		actives = append(actives, a)
	}
	rows.Close()
	// A query failing while it runs ends the rows without a row: say so
	// rather than show an empty list.
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}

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
		// LastDisposition is the stock's latest disposition announced by the
		// day: the business days since it ended (ended), the last day a new
		// one would be a repeat (repeat_until, the 29th business day after
		// its announcement) and whether the next day's would be (repeat_next).
		LastDisposition json.RawMessage `json:"last_disposition"`
		Year            int             `json:"year_count"`
		Credit          json.RawMessage `json:"credit"`
	}
	rows, err = s.S.DB.Query(ctx, `SELECT w.symbol,COALESCE(i.name,w.name),w.market,w.routes,w.needs_first,w.official,w.situation,w.level,w.distance,w.thresholds,w.evidence,
 EXISTS(SELECT 1 FROM watchlists x WHERE x.user_id=$2 AND x.symbol=w.symbol) OR EXISTS(SELECT 1 FROM watchlist_group_members x WHERE x.user_id=$2 AND x.symbol=w.symbol),
 a.date::text,a.description,
 EXISTS(SELECT 1 FROM exchange_dispositions d WHERE d.symbol=w.symbol AND d.announced_on=$3::date AND d.condition NOT LIKE '%公司債%'),
 CASE WHEN p.symbol IS NOT NULL THEN jsonb_build_object('announced_on',p.announced_on,'start',p.period_start,'end',p.period_end,'condition',p.condition,'repeat',p.repeat,
  'state',CASE WHEN p.period_start>w.date THEN 'upcoming' WHEN p.period_end>=w.date THEN 'active' ELSE 'ended' END,
  'ended',(SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date>p.period_end AND c.date<=w.date),
  'repeat_until',u.date,'repeat_next',$3::date IS NOT NULL AND
  (SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date>p.announced_on AND c.date<=$3::date)<=29) END,
 (SELECT count(*) FROM exchange_dispositions y WHERE y.symbol=w.symbol AND y.condition NOT LIKE '%公司債%' AND y.announced_on>w.date-365 AND y.announced_on<=w.date)::int,
 `+creditSQL("w.symbol", "w.date", "$5")+`
 FROM disposition_watch w LEFT JOIN instruments i ON i.symbol=w.symbol
 LEFT JOIN LATERAL(SELECT date,description FROM exchange_attention a WHERE a.symbol=w.symbol AND a.date<=w.date ORDER BY a.date DESC LIMIT 1) a ON true
 LEFT JOIN LATERAL(SELECT * FROM exchange_dispositions p WHERE p.symbol=w.symbol AND p.condition NOT LIKE '%公司債%' AND p.announced_on<=w.date
  ORDER BY p.announced_on DESC,p.period_start DESC LIMIT 1) p ON true
 LEFT JOIN LATERAL(SELECT c.date FROM market_calendar c WHERE c.is_open AND c.date>p.announced_on ORDER BY c.date OFFSET 28 LIMIT 1) u ON true
 WHERE w.date=$1::date AND w.version=$4
 ORDER BY array_position(ARRAY['高','中','低'],w.level),w.distance NULLS LAST,w.symbol`, day, uid, next, alg.ID, margin)
	if err != nil {
		s.dbError(w, err)
		return
	}
	watches := []watch{}
	for rows.Next() {
		var x watch
		if err = rows.Scan(&x.Symbol, &x.Name, &x.Market, &x.Routes, &x.NeedsFirst, &x.Official, &x.Situation, &x.Level, &x.Distance,
			&x.Thresholds, &x.Evidence, &x.Watched, &x.Last, &x.LastText, &x.Disposed, &x.LastDisposition, &x.Year, &x.Credit); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		x.Situation = provider.CandidateSituation(x.Situation)
		watches = append(watches, x)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}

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
 FROM disposition_watch w WHERE w.version=$1 AND w.date<(SELECT max(date) FROM disposition_watch_days WHERE version=$1))
SELECT level,count(*)::int,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM exchange_dispositions d WHERE d.symbol=w.symbol AND d.announced_on=w.next
 AND d.condition NOT LIKE '%公司債%'))::int,min(date)::text,max(date)::text
 FROM w WHERE next IS NOT NULL GROUP BY level ORDER BY array_position(ARRAY['高','中','低'],level)`, alg.ID)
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
		"version": alg.ID, "versions": disposition.Algorithms, "default_version": disposition.Default().ID,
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

// dispositionVersion reads the version asked for: the default without one.
func dispositionVersion(w http.ResponseWriter, r *http.Request) (disposition.Algorithm, bool) {
	id := r.URL.Query().Get("version")
	if id == "" {
		return disposition.Default(), true
	}
	alg, ok := disposition.ByID(id)
	if !ok {
		fail(w, 400, "沒有這個推論版本")
	}
	return alg, ok
}

type levelRecord struct {
	Level string `json:"level"`
	Cases int    `json:"cases"`
	Hits  int    `json:"hits"`
}

// dispositionVerification follows the published odds day by day: from the
// first published day (disposition.LiveFrom), each day's candidates against
// the dispositions announced the next business day, for the version asked
// for, with the dispositions it did not see and the 高 that did not come;
// and every version's record over those days and over the history before.
func (s *Server) dispositionVerification(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	alg, ok := dispositionVersion(w, r)
	if !ok {
		return
	}
	type stock struct {
		Symbol    string  `json:"symbol"`
		Name      string  `json:"name"`
		Level     *string `json:"level,omitempty"`
		Condition string  `json:"condition,omitempty"`
	}
	type day struct {
		Date     string        `json:"date"`
		Next     string        `json:"next"`
		Levels   []levelRecord `json:"levels"`
		Missed   []stock       `json:"missed"`     // announced, not a candidate
		Disposed []stock       `json:"disposed"`   // announced, a candidate
		Wrong    []stock       `json:"wrong_high"` // 高, not announced
	}
	// A day is verified once its next business day is computed: that day's
	// lists were read.
	rows, err := s.S.DB.Query(ctx, `WITH days AS(
 SELECT d.date,(SELECT min(c.date) FROM market_calendar c WHERE c.is_open AND c.date>d.date) next FROM disposition_watch_days d
 WHERE d.version=$1 AND d.date>=$2::date)
SELECT date::text,next::text FROM days WHERE next IS NOT NULL
 AND EXISTS(SELECT 1 FROM disposition_watch_days x WHERE x.version=$1 AND x.date=days.next) ORDER BY date LIMIT $3`, alg.ID, disposition.LiveFrom, disposition.LiveDays)
	if err != nil {
		s.dbError(w, err)
		return
	}
	days := []day{}
	for rows.Next() {
		var d day
		if err = rows.Scan(&d.Date, &d.Next); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		d.Levels, d.Missed, d.Disposed, d.Wrong = []levelRecord{}, []stock{}, []stock{}, []stock{}
		days = append(days, d)
	}
	rows.Close()
	for i := range days {
		d := &days[i]
		rows, err := s.S.DB.Query(ctx, `SELECT w.level,count(*)::int,count(*) FILTER(WHERE x.symbol IS NOT NULL)::int
 FROM disposition_watch w LEFT JOIN (SELECT DISTINCT symbol FROM exchange_dispositions WHERE announced_on=$3::date AND condition NOT LIKE '%公司債%') x ON x.symbol=w.symbol
 WHERE w.version=$1 AND w.date=$2::date GROUP BY w.level ORDER BY array_position(ARRAY['高','中','低'],w.level)`, alg.ID, d.Date, d.Next)
		if err != nil {
			s.dbError(w, err)
			return
		}
		for rows.Next() {
			var l levelRecord
			if err = rows.Scan(&l.Level, &l.Cases, &l.Hits); err != nil {
				rows.Close()
				s.dbError(w, err)
				return
			}
			d.Levels = append(d.Levels, l)
		}
		rows.Close()
		rows, err = s.S.DB.Query(ctx, `SELECT x.symbol,COALESCE(i.name,x.name),w.level,x.condition FROM exchange_dispositions x
 JOIN instruments i ON i.symbol=x.symbol AND i.kind IN ('stock','etf')
 LEFT JOIN disposition_watch w ON w.version=$1 AND w.date=$2::date AND w.symbol=x.symbol
 WHERE x.announced_on=$3::date AND x.condition NOT LIKE '%公司債%' ORDER BY w.level IS NULL DESC,x.symbol`, alg.ID, d.Date, d.Next)
		if err != nil {
			s.dbError(w, err)
			return
		}
		for rows.Next() {
			var x stock
			if err = rows.Scan(&x.Symbol, &x.Name, &x.Level, &x.Condition); err != nil {
				rows.Close()
				s.dbError(w, err)
				return
			}
			if x.Level == nil {
				d.Missed = append(d.Missed, x)
			} else {
				d.Disposed = append(d.Disposed, x)
			}
		}
		rows.Close()
		rows, err = s.S.DB.Query(ctx, `SELECT w.symbol,COALESCE(i.name,w.name) FROM disposition_watch w LEFT JOIN instruments i ON i.symbol=w.symbol
 WHERE w.version=$1 AND w.date=$2::date AND w.level='高' AND NOT EXISTS(SELECT 1 FROM exchange_dispositions x WHERE x.symbol=w.symbol
 AND x.announced_on=$3::date AND x.condition NOT LIKE '%公司債%') ORDER BY w.symbol`, alg.ID, d.Date, d.Next)
		if err != nil {
			s.dbError(w, err)
			return
		}
		for rows.Next() {
			var x stock
			if err = rows.Scan(&x.Symbol, &x.Name); err != nil {
				rows.Close()
				s.dbError(w, err)
				return
			}
			d.Wrong = append(d.Wrong, x)
		}
		rows.Close()
	}
	// Every version's record: the published days followed so far, and the
	// history before them.
	type versionRecord struct {
		ID      string        `json:"id"`
		Live    []levelRecord `json:"live"`
		History []levelRecord `json:"history"`
	}
	var last string
	if len(days) > 0 {
		last = days[len(days)-1].Date
	}
	records := []versionRecord{}
	for _, a := range disposition.Algorithms {
		v := versionRecord{ID: a.ID, Live: []levelRecord{}, History: []levelRecord{}}
		rows, err := s.S.DB.Query(ctx, `WITH w AS(
 SELECT w.date,w.symbol,w.level,(SELECT min(c.date) FROM market_calendar c WHERE c.is_open AND c.date>w.date) next
 FROM disposition_watch w WHERE w.version=$1 AND w.date<=COALESCE(NULLIF($3,'')::date,$2::date-1))
SELECT w.date>=$2::date,level,count(*)::int,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM exchange_dispositions d WHERE d.symbol=w.symbol AND d.announced_on=w.next
 AND d.condition NOT LIKE '%公司債%'))::int FROM w WHERE next IS NOT NULL GROUP BY 1,2 ORDER BY 1,array_position(ARRAY['高','中','低'],level)`,
			a.ID, disposition.LiveFrom, last)
		if err != nil {
			s.dbError(w, err)
			return
		}
		for rows.Next() {
			var live bool
			var l levelRecord
			if err = rows.Scan(&live, &l.Level, &l.Cases, &l.Hits); err != nil {
				rows.Close()
				s.dbError(w, err)
				return
			}
			if live {
				v.Live = append(v.Live, l)
			} else {
				v.History = append(v.History, l)
			}
		}
		rows.Close()
		records = append(records, v)
	}
	write(w, 200, map[string]any{"version": alg.ID, "live_from": disposition.LiveFrom, "target": disposition.LiveDays,
		"days": days, "records": records, "versions": disposition.Algorithms})
}
