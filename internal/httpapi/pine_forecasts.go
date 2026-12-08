package httpapi

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/realtime"
)

// Each announcement is a complete snapshot. An event ID stays the same
// if the issuer changes a date or cancels the event in a later release.
type pineForecast struct {
	Symbol    string              `json:"symbol"`
	Kind      string              `json:"kind"`
	EventID   string              `json:"event_id"`
	Available *int64              `json:"available_at"`
	Currency  string              `json:"currency"`
	Source    string              `json:"source"`
	Cancelled bool                `json:"cancelled"`
	Fields    map[string]*float64 `json:"fields"`
}

func (s *Server) importPineForecast(w http.ResponseWriter, r *http.Request) {
	var f pineForecast
	if !decode(w, r, &f) {
		return
	}
	if !pineCompanyKey.MatchString(f.Symbol) || (f.Kind != "earnings" && f.Kind != "dividends") ||
		strings.TrimSpace(f.EventID) == "" || len(f.EventID) > 128 || strings.TrimSpace(f.Source) == "" || len(f.Source) > 512 ||
		f.Available == nil || !validPineMillis(*f.Available) || (f.Currency != "" && !pineCurrencyKey.MatchString(f.Currency)) {
		fail(w, 400, "預告需指定商品、種類、事件識別碼、來源及可得時間")
		return
	}
	if f.Fields == nil {
		f.Fields = map[string]*float64{}
	}
	if f.Cancelled && len(f.Fields) > 0 {
		fail(w, 400, "撤銷預告不能附帶預估值")
		return
	}
	var scheduled *int64
	for field, value := range f.Fields {
		date := field == "ex_date" || field == "pay_date" || field == "period_end_time" || field == "time"
		valid := f.Kind == "dividends" && (field == "ex_date" || field == "pay_date" || field == "amount") ||
			f.Kind == "earnings" && (field == "time" || field == "period_end_time" || field == "revenue" || field == "eps")
		if !valid {
			fail(w, 400, "此預告不接受 "+field)
			return
		}
		if value == nil {
			delete(f.Fields, field)
			continue
		}
		v := *value
		if (date && (!validPineMillis(int64(v)) || math.Trunc(v) != v)) ||
			(!date && f.Currency == "") || (field == "amount" && v < 0) {
			fail(w, 400, "預告的日期請用 Unix 毫秒，金額需採商品幣別，欄位必須對應事件種類")
			return
		}
		if field == "time" || field == "ex_date" {
			ms := int64(v)
			scheduled = &ms
		}
	}
	if !f.Cancelled && scheduled == nil {
		fail(w, 400, "盈餘預告需有 time，股利預告需有 ex_date")
		return
	}
	fields, _ := json.Marshal(f.Fields)
	tag, err := s.S.DB.Exec(r.Context(), `INSERT INTO pine_forecasts(symbol,kind,event_id,available_ms,scheduled_ms,currency,fields,source,cancelled)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(symbol,kind,event_id,available_ms) DO UPDATE SET source=EXCLUDED.source
		WHERE pine_forecasts.fields=EXCLUDED.fields AND pine_forecasts.source=EXCLUDED.source AND pine_forecasts.currency=EXCLUDED.currency
		AND pine_forecasts.cancelled=EXCLUDED.cancelled`, f.Symbol, f.Kind, f.EventID, *f.Available, scheduled, f.Currency, fields, f.Source, f.Cancelled)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, 409, "同一預告在相同可得時間已有不同內容")
		return
	}
	write(w, 200, map[string]any{"event_id": f.EventID})
}

func (s *Server) readPineForecast(w http.ResponseWriter, r *http.Request, key pineSeriesKey, end string) {
	// TradingView's delayed TWSE ticker names the same company: a chart on
	// TWSE_DLY:2330 reads TSMC's next dividend as TWSE:2330 does.
	if exchange, code, ok := strings.Cut(key.Symbol, ":"); ok && exchange == "TWSE_DLY" {
		key.Symbol = "TWSE:" + code
	}
	day, _ := time.ParseInLocation(time.DateOnly, end, realtime.Taipei)
	cutoff := min(day.AddDate(0, 0, 1).UnixMilli()-1, time.Now().UnixMilli())
	if stamp := r.URL.Query().Get("as_of"); stamp != "" {
		asOf, err := strconv.ParseInt(stamp, 10, 64)
		if err != nil || !validPineMillis(asOf) {
			fail(w, 400, "預告的初算時間必須是有效的 Unix 毫秒")
			return
		}
		cutoff = min(cutoff, asOf)
	}
	var fields map[string]float64
	var currency, source string
	err := s.S.DB.QueryRow(r.Context(), `WITH latest AS (
		SELECT DISTINCT ON (event_id) * FROM pine_forecasts WHERE symbol=$1 AND kind=$2 AND available_ms<=$3
		ORDER BY event_id,available_ms DESC
	) SELECT fields,currency,source FROM latest WHERE NOT cancelled AND scheduled_ms>$3
	ORDER BY scheduled_ms,available_ms DESC,event_id LIMIT 1`, key.Symbol, key.Field, cutoff).Scan(&fields, &currency, &source)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	if key.Field == "dividends" {
		local, unit, notice, e := s.forecastDividendNotice(r, key.Symbol, cutoff)
		if e != nil {
			s.dbError(w, e)
			return
		}
		if local != nil && (fields == nil || local["ex_date"] < fields["ex_date"]) {
			fields, currency, source = local, unit, notice
		}
	}
	if fields == nil {
		fields = map[string]float64{}
	}
	write(w, 200, map[string]any{"forecast": fields, "unit": currency, "dataset": source, "items": []pineEventPoint{}})
}

// pineEventDay is how TradingView stamps the date of an upcoming dividend:
// 11:59 UTC of the day, 19:59 in Taipei (TSMC's ex-date 2026-12-10 and pay date
// 2027-01-07, GlobalWafers' 2026-12-29 and 2027-01-22, read on 2026-12-04).
func pineEventDay(date string) (time.Time, error) {
	day, err := time.Parse(time.DateOnly, date)
	return day.Add(11*time.Hour + 59*time.Minute), err
}

// pineAnnouncedCash is an announced cash dividend as TradingView reports it:
// the six decimal places of the issuer's notice (TSMC's 7.00000137 is 7.000001,
// the amount the exchange lists), in the feed's precision (7.00000095).
func pineAnnouncedCash(v float64) float64 {
	return pineCashDividend(math.Round(v*1e6) / 1e6)
}

// FinMind dates a TaiwanStockDividend record by its record date, which falls
// after the ex-date. A notice is known from its announcement date and from
// when the site received it, so the record date must not limit the search.
func (s *Server) forecastDividendNotice(r *http.Request, symbol string, cutoff int64) (map[string]float64, string, string, error) {
	exchange, code, _ := strings.Cut(symbol, ":")
	asOf := time.UnixMilli(cutoff).In(realtime.Taipei)
	rows, err := s.S.DB.Query(r.Context(), `SELECT r.payload,i.kind FROM dataset_records r JOIN instruments i ON i.symbol=r.symbol
		LEFT JOIN research_publications p ON (p.dataset,p.symbol,p.period,p.record_key,p.revision)=(r.dataset,r.symbol,r.date,r.record_key,r.revision)
			AND p.available_at>=p.published_at AND p.source_url<>''
		LEFT JOIN LATERAL (SELECT market FROM market_periods WHERE symbol=r.symbol AND from_date<=$2::date AND (to_date IS NULL OR to_date>=$2::date)
			ORDER BY from_date DESC LIMIT 1) mp ON true
		WHERE r.dataset='TaiwanStockDividend' AND r.symbol=$1
		AND COALESCE(p.available_at,r.fetched_at)<=to_timestamp($3::double precision/1000)
		AND CASE COALESCE(mp.market,i.market) WHEN 'twse' THEN 'TWSE' WHEN 'tpex' THEN 'TPEX' WHEN 'emerging' THEN 'TPEX' END=$4
		AND r.payload->>'CashExDividendTradingDate'>=$2::text AND r.payload->>'AnnouncementDate'<=$2::text
		AND NOT EXISTS(SELECT 1 FROM pine_forecasts f WHERE f.symbol=$5 AND f.kind='dividends' AND f.available_ms<=$3
			AND (f.event_id='TaiwanStockDividend/'||r.date::text||'/'||r.record_key
			  OR to_char(to_timestamp(f.scheduled_ms::double precision/1000) AT TIME ZONE 'Asia/Taipei','YYYY-MM-DD')=r.payload->>'CashExDividendTradingDate'))
		ORDER BY r.payload->>'CashExDividendTradingDate',COALESCE(p.available_at,r.fetched_at) DESC,r.revision DESC,r.record_key`, code, asOf.Format(time.DateOnly), cutoff, exchange, symbol)
	if err != nil {
		return nil, "", "", err
	}
	defer rows.Close()
	for rows.Next() {
		var raw []byte
		var kind string
		if err = rows.Scan(&raw, &kind); err != nil {
			return nil, "", "", err
		}
		var p struct {
			AnnouncementDate, CashExDividendTradingDate, CashDividendPaymentDate string
			CashEarningsDistribution, CashStatutorySurplus                       *float64
		}
		if json.Unmarshal(raw, &p) != nil {
			continue
		}
		if _, err = time.Parse(time.DateOnly, p.AnnouncementDate); err != nil {
			continue
		}
		ex, e := pineEventDay(p.CashExDividendTradingDate)
		if e != nil || ex.UnixMilli() <= cutoff {
			continue
		}
		fields := map[string]float64{"ex_date": float64(ex.UnixMilli())}
		if pay, e := pineEventDay(p.CashDividendPaymentDate); e == nil && !pay.Before(ex) {
			fields["pay_date"] = float64(pay.UnixMilli())
		}
		unit := "TWD"
		if kind == "etf" && strings.ContainsAny(code[len(code)-1:], "KMSC") {
			unit = ""
		}
		if unit != "" && (p.CashEarningsDistribution != nil || p.CashStatutorySurplus != nil) {
			amount := 0.0
			if p.CashEarningsDistribution != nil {
				amount += *p.CashEarningsDistribution
			}
			if p.CashStatutorySurplus != nil {
				amount += *p.CashStatutorySurplus
			}
			fields["amount"] = pineAnnouncedCash(amount)
		}
		return fields, unit, "TaiwanStockDividend", nil
	}
	return nil, "", "", rows.Err()
}
