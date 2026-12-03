package httpapi

import (
	"net/http"
	"slices"
	"sort"
	"time"

	"twstock/internal/provider"
	"twstock/internal/realtime"
)

// pineBoardCurrencies are the currencies of the Bank of Taiwan board rates the
// site imports, besides the Taiwan dollar itself.
func pineBoardCurrencies() []string {
	if d, ok := provider.Lookup("TaiwanExchangeRate"); ok {
		return d.DataIDs
	}
	return nil
}

// writePineCurrencyRate answers request.currency_rate(from, to) from the Bank
// of Taiwan board rates: the units of `to` per unit of `from`. A foreign
// currency's Taiwan dollar rate is the mid of the spot buying and selling
// rates, or of the cash rates when the spot rates are absent. A pair of
// foreign currencies crosses through the Taiwan dollar on the same date. The
// board closes in the afternoon, so a rate takes effect from the next session.
// TradingView uses FX_IDC closing rates, so these values await comparison.
func (s *Server) writePineCurrencyRate(w http.ResponseWriter, r *http.Request, from, to, end string) {
	supported := pineBoardCurrencies()
	var wanted []string
	for _, code := range []string{from, to} {
		if code == "TWD" {
			continue
		}
		if !slices.Contains(supported, code) {
			fail(w, 422, "本站匯率資料集未收錄 "+code)
			return
		}
		wanted = append(wanted, code)
	}
	rows, err := s.S.DB.Query(r.Context(), `SELECT DISTINCT ON (symbol,date) symbol,date::text,
		CASE WHEN (payload->>'spot_buy')::float8>0 AND (payload->>'spot_sell')::float8>0
		       THEN ((payload->>'spot_buy')::float8+(payload->>'spot_sell')::float8)/2
		     WHEN (payload->>'cash_buy')::float8>0 AND (payload->>'cash_sell')::float8>0
		       THEN ((payload->>'cash_buy')::float8+(payload->>'cash_sell')::float8)/2 END
		FROM dataset_records WHERE dataset='TaiwanExchangeRate' AND symbol=ANY($1) AND date<=$2::date
		ORDER BY symbol,date,revision DESC,record_key DESC`, wanted, end)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer rows.Close()
	rates := map[string]map[string]float64{}
	for rows.Next() {
		var code, date string
		var mid *float64
		if err = rows.Scan(&code, &date, &mid); err != nil {
			s.dbError(w, err)
			return
		}
		if mid == nil {
			continue
		}
		if rates[date] == nil {
			rates[date] = map[string]float64{}
		}
		rates[date][code] = *mid
	}
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	if len(rates) == 0 {
		fail(w, 422, "本站尚未匯入 "+from+"/"+to+" 的臺灣銀行牌告匯率")
		return
	}
	dates := make([]string, 0, len(rates))
	for date := range rates {
		dates = append(dates, date)
	}
	sort.Strings(dates)
	twd := func(day map[string]float64, code string) (float64, bool) {
		if code == "TWD" {
			return 1, true
		}
		value, ok := day[code]
		return value, ok && value > 0
	}
	items := []pineEventPoint{}
	for _, date := range dates {
		fromTWD, ok1 := twd(rates[date], from)
		toTWD, ok2 := twd(rates[date], to)
		if !ok1 || !ok2 {
			continue
		}
		day, err := time.ParseInLocation(time.DateOnly, date, realtime.Taipei)
		if err != nil {
			continue
		}
		value := fromTWD / toTWD
		items = append(items, pineEventPoint{Time: day.Add(16 * time.Hour).UnixMilli(), Value: &value})
	}
	write(w, 200, map[string]any{"items": items, "dataset": "TaiwanExchangeRate 臺灣銀行牌告即期中價", "unit": to + "/" + from})
}
