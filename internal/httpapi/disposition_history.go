package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"twstock/internal/store"

	"github.com/jackc/pgx/v5"
)

// dispositionHistory is one stock's disposition record by a day (today
// without one): every disposition the exchanges announced for it, newest
// first, its attention announcements in the 30 business days to the day, and
// whether a disposition announced the next business day would be a repeat.
//
// q names the stock by its code or name. A code or name matching exactly,
// or one stock alone, is the stock; otherwise the matches come back as
// choices.
//
// A repeat is a disposition announced within 29 business days after the
// stock's previous one: all 734 repeats announced from 2021-09 were, and
// no first disposition was from the 30th day on (docs/disposition.md).
func (s *Server) dispositionHistory(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		fail(w, 400, "請輸入股票代號或名稱")
		return
	}
	day := r.URL.Query().Get("date")
	if day == "" {
		day = store.TaipeiNow().Format(time.DateOnly)
	} else if _, err := time.Parse(time.DateOnly, day); err != nil {
		fail(w, 400, "日期格式錯誤")
		return
	}
	type instrument struct {
		Symbol string `json:"symbol"`
		Name   string `json:"name"`
		Market string `json:"market"`
	}
	rows, err := s.S.DB.Query(ctx, `SELECT symbol,name,market FROM instruments WHERE kind IN ('stock','etf')
 AND (symbol=$1 OR name=$1 OR symbol LIKE $1||'%' OR name LIKE '%'||$1||'%')
 ORDER BY symbol=$1 DESC,name=$1 DESC,symbol LIKE $1||'%' DESC,length(symbol),symbol LIMIT 9`, q)
	if err != nil {
		s.dbError(w, err)
		return
	}
	matches := []instrument{}
	for rows.Next() {
		var x instrument
		if err = rows.Scan(&x.Symbol, &x.Name, &x.Market); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		matches = append(matches, x)
	}
	rows.Close()
	if len(matches) == 0 {
		fail(w, 404, "找不到這檔股票")
		return
	}
	stock := matches[0]
	if stock.Symbol != q && stock.Name != q && len(matches) > 1 {
		if len(matches) > 8 {
			matches = matches[:8]
		}
		write(w, 200, map[string]any{"choices": matches})
		return
	}

	type disposition struct {
		Announced    string `json:"announced_on"`
		Start        string `json:"start"`
		End          string `json:"end"`
		Days         int    `json:"days"`
		Condition    string `json:"condition"`
		Measure      string `json:"measure"`
		Repeat       bool   `json:"repeat"`
		DayTrade     bool   `json:"day_trade"`
		MatchMinutes int    `json:"match_minutes"`
		Prepay       string `json:"prepay"`
		// Gap is the business days since the previous disposition's
		// announcement, none for the first in the record.
		Gap *int `json:"gap"`
	}
	rows, err = s.S.DB.Query(ctx, `SELECT d.announced_on::text,d.period_start::text,d.period_end::text,
 (SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date BETWEEN d.period_start AND d.period_end)::int,
 d.condition,d.measure,d.repeat,d.day_trade,d.match_minutes,d.prepay,
 (SELECT count(*) FROM market_calendar c WHERE c.is_open AND c.date>d.previous AND c.date<=d.announced_on)::int
 FROM (SELECT *,lag(announced_on) OVER (ORDER BY announced_on,period_start) previous FROM exchange_dispositions
  WHERE symbol=$1 AND condition NOT LIKE '%公司債%' AND announced_on<=$2::date) d
 ORDER BY d.announced_on DESC,d.period_start DESC LIMIT 200`, stock.Symbol, day)
	if err != nil {
		s.dbError(w, err)
		return
	}
	dispositions := []disposition{}
	for rows.Next() {
		var x disposition
		var gap int
		if err = rows.Scan(&x.Announced, &x.Start, &x.End, &x.Days, &x.Condition, &x.Measure, &x.Repeat, &x.DayTrade, &x.MatchMinutes, &x.Prepay, &gap); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		dispositions = append(dispositions, x)
		dispositions[len(dispositions)-1].Gap = &gap
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	if n := len(dispositions); n > 0 && n < 200 {
		dispositions[n-1].Gap = nil
	}

	// The 30 business days to the day, the day included when it is one.
	var since string
	if err = s.S.DB.QueryRow(ctx, `SELECT COALESCE(min(date),$1::date)::text FROM (SELECT date FROM market_calendar WHERE is_open AND date<=$1::date
 ORDER BY date DESC LIMIT 30) d`, day).Scan(&since); err != nil {
		s.dbError(w, err)
		return
	}
	type attention struct {
		Date        string  `json:"date"`
		Clauses     []int16 `json:"clauses"`
		Counted     bool    `json:"counted"`
		Description string  `json:"description"`
	}
	rows, err = s.S.DB.Query(ctx, `SELECT date::text,clauses,counted,description FROM exchange_attention
 WHERE symbol=$1 AND date BETWEEN $2::date AND $3::date ORDER BY date DESC,market`, stock.Symbol, since, day)
	if err != nil {
		s.dbError(w, err)
		return
	}
	attentions := []attention{}
	counted := 0
	for rows.Next() {
		var x attention
		if err = rows.Scan(&x.Date, &x.Clauses, &x.Counted, &x.Description); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		if x.Counted {
			counted++
		}
		attentions = append(attentions, x)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}

	summary := map[string]any{"total": len(dispositions), "attention": len(attentions), "counted": counted, "since": since}
	var year int
	s.S.DB.QueryRow(ctx, `SELECT count(*)::int FROM exchange_dispositions WHERE symbol=$1 AND condition NOT LIKE '%公司債%'
 AND announced_on>$2::date-365 AND announced_on<=$2::date`, stock.Symbol, day).Scan(&year)
	summary["year"] = year
	var next *string
	s.S.DB.QueryRow(ctx, `SELECT min(date)::text FROM market_calendar WHERE is_open AND date>$1::date`, day).Scan(&next)
	summary["next"] = next
	if len(dispositions) > 0 {
		last := dispositions[0]
		var until *string
		err = s.S.DB.QueryRow(ctx, `SELECT date::text FROM market_calendar WHERE is_open AND date>$1::date ORDER BY date OFFSET 28 LIMIT 1`, last.Announced).Scan(&until)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			s.dbError(w, err)
			return
		}
		summary["repeat_until"] = until
		// Counted, not compared with until: the schedule ahead may end
		// before the 29th day.
		repeat := false
		if next != nil {
			s.S.DB.QueryRow(ctx, `SELECT count(*)<=29 FROM market_calendar WHERE is_open AND date>$1::date AND date<=$2::date`, last.Announced, *next).Scan(&repeat)
		}
		summary["repeat_next"] = repeat
		summary["active"] = last.End >= day
	}
	var first *string
	s.S.DB.QueryRow(ctx, `SELECT min(announced_on)::text FROM exchange_dispositions`).Scan(&first)
	var credit json.RawMessage
	if err = s.S.DB.QueryRow(ctx, `SELECT `+creditSQL("$1", "$2::date", "$3"), stock.Symbol, day, s.marginDay(ctx, day)).Scan(&credit); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"stock": stock, "date": day, "dispositions": dispositions, "attention": attentions,
		"summary": summary, "records_from": first, "credit": credit})
}

// creditSQL is a stock's 融資融券 status by a day, as JSON: the notes of its
// latest margin record by the day, which state the next business day's
// status (O 停止融資, X 停止融券, @ 融資分配, % 融券分配, ! 停止買賣 and,
// on TPEx, * and A～D with digits for a lowered margin ratio), the record's
// date, whether the stock had one on the margin data's day (eligible: a
// stock without is not a margin-trading security), and its short-sale stops
// (停券, start being the last day to cover) not over by the day; a stop
// without an end date (448 so far, mostly 股東常會, 減資, 現金增資) is left
// out, its stop being in the notes (X) while it runs. sym and day
// are SQL expressions of the query; marginDay the parameter holding the
// margin data's latest day by the day (marginDay), none when unknown.
func creditSQL(sym, day, marginDay string) string {
	return `(SELECT jsonb_build_object('date',m.date,'note',COALESCE(m.note,''),'known',` + marginDay + `::date IS NOT NULL,
 'eligible',m.date IS NOT NULL AND m.date>=` + marginDay + `::date,
 'stops',COALESCE((SELECT jsonb_agg(jsonb_build_object('start',s.date,'end',s.payload->>'end_date','reason',s.payload->>'reason') ORDER BY s.date)
  FROM dataset_records s WHERE s.dataset='TaiwanStockMarginShortSaleSuspension' AND s.symbol=` + sym + `
  AND CASE WHEN s.payload->>'end_date'~'^\d{4}-\d{2}-\d{2}$' THEN (s.payload->>'end_date')::date END>` + day + ` AND s.date<=` + day + `+60),'[]'::jsonb))
 FROM (SELECT 1) one LEFT JOIN LATERAL(SELECT r.date,r.payload->>'Note' note FROM dataset_records r
  WHERE r.dataset='TaiwanStockMarginPurchaseShortSale' AND r.symbol=` + sym + ` AND r.date<=` + day + ` ORDER BY r.date DESC LIMIT 1) m ON true)`
}

// marginDay is the margin data's latest day by day: 2330's, a stock always
// eligible, so the day's records are in. None without margin data.
func (s *Server) marginDay(ctx context.Context, day string) *string {
	var d *string
	s.S.DB.QueryRow(ctx, `SELECT max(date)::text FROM dataset_records WHERE dataset='TaiwanStockMarginPurchaseShortSale' AND symbol='2330' AND date<=$1::date`, day).Scan(&d)
	return d
}
