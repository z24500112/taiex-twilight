package httpapi

import (
	"net/http"
	"time"
)

// Return the exchange schedule without requiring future price bars.
func (s *Server) pineCalendar(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	from, fromErr := time.Parse(time.DateOnly, q.Get("from"))
	to, toErr := time.Parse(time.DateOnly, q.Get("to"))
	last := from.AddDate(0, 0, 370)
	if q.Get("history") == "all" {
		last = from.AddDate(60, 0, 0)
	}
	if fromErr != nil || toErr != nil || to.Before(from) || to.After(last) {
		fail(w, http.StatusBadRequest, "交易日曆日期無效或超過查詢範圍")
		return
	}
	// The market collector already stores the historical stock trading dates
	// and the exchange's published schedule. Reuse those sources for the
	// sessions not yet covered by the stock chart's observed calendar.
	// The native multi-day grid retained four historical sessions after the
	// market closed. Keep the observed grid and actual sessions independent.
	const query = `WITH sessions AS (
		SELECT d::date AS date, CASE
		WHEN EXISTS (SELECT 1 FROM market_holidays h WHERE h.date=d::date)
		  OR EXISTS (SELECT 1 FROM calendar c WHERE c.date=d::date AND c.market='all' AND NOT c.is_open) THEN false
		WHEN EXISTS (SELECT 1 FROM calendar c WHERE c.date=d::date AND c.is_open) THEN true
		WHEN m.source IN ('歷史交易日曆','歷史交易日資料','國內市場年度休市表＋臺指期交易規則','已確認市場休市')
		  OR m.source LIKE '國內市場休市表：%' THEN m.is_open
		WHEN extract(isodow FROM d)>=6 THEN false
		ELSE NULL END AS is_open
		FROM generate_series($1::timestamp, $2::timestamp, interval '1 day') d
		LEFT JOIN market_calendar m ON m.date=d::date
	)
	SELECT jsonb_build_object('date', date, 'open', is_open) ||
		CASE WHEN NOT is_open AND date IN ('2023-08-03','2024-10-02','2024-10-03','2025-12-25')
		  THEN '{"multi_day_open":true}'::jsonb ELSE '{}'::jsonb END
	FROM sessions ORDER BY date`
	rows, err := s.S.JSON(r.Context(), query, q.Get("from"), q.Get("to"))
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, http.StatusOK, map[string]any{"items": rows})
}
