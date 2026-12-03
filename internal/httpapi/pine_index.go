package httpapi

import (
	"net/http"

	"twstock/internal/analysis"
)

// pineIndexMarkets maps the market index products to the exchange whose
// session they follow.
var pineIndexMarkets = map[string]string{"TAIEX": "twse", "TPEX": "tpex"}

// pineIndexBars serves the official daily bars of the exchange price indices
// in the shape of the stock price history. The indices have no volume.
func (s *Server) pineIndexBars(w http.ResponseWriter, r *http.Request) {
	product := r.PathValue("symbol")
	market, ok := pineIndexMarkets[product]
	if !ok {
		fail(w, 404, "本站找不到此指數")
		return
	}
	end := r.URL.Query().Get("end")
	if !analysis.ValidDate(end) {
		fail(w, 400, "請提供有效的 Pine 分析截止日期")
		return
	}
	rows, err := s.S.DB.Query(r.Context(), `SELECT DISTINCT ON (trading_date) trading_date::text,
		(payload->>'open')::float8,(payload->>'high')::float8,(payload->>'low')::float8,(payload->>'close')::float8
		FROM market_bars WHERE product=$1 AND contract='' AND resolution='day' AND session='day' AND source_kind='official'
		  AND trading_date<=$2::date AND jsonb_typeof(payload->'close')='number'
		ORDER BY trading_date,revision DESC`, product, end)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer rows.Close()
	type bar struct {
		Date   string   `json:"date"`
		Open   *float64 `json:"open"`
		High   *float64 `json:"high"`
		Low    *float64 `json:"low"`
		Close  *float64 `json:"close"`
		Volume *float64 `json:"volume"`
		Market string   `json:"market"`
	}
	items := []bar{}
	for rows.Next() {
		item := bar{Market: market}
		if err = rows.Scan(&item.Date, &item.Open, &item.High, &item.Low, &item.Close); err != nil {
			s.dbError(w, err)
			return
		}
		items = append(items, item)
	}
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"items": items, "unit": "index points"})
}
