package httpapi

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/realtime"
)

type pineSeriesKey struct {
	Function string `json:"function"`
	Symbol   string `json:"symbol"`
	Field    string `json:"field"`
	Period   string `json:"period"`
}

var pineCurrencyKey = regexp.MustCompile(`^(?:[A-Z]{3}|USDT)$`)
var pinePerShareUnit = regexp.MustCompile(`^[A-Z]{3}/share$`)
var pineCompanyKey = regexp.MustCompile(`^[A-Z0-9_]{1,32}:[A-Z0-9_.!^-]{1,96}$`)
var pineSeedRepo = regexp.MustCompile(`^seed_[a-z0-9_-]{1,95}$`)
var pineSeedSymbol = regexp.MustCompile(`^[A-Z0-9._]{1,42}$`)
var pineQuandlCode = regexp.MustCompile(`^[A-Z0-9_]{1,90}/[A-Z0-9_.-]{1,90}$`)
var pineColumnIndex = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})$`)

// Generated from the Pine manuals and financial Help Center by
// scripts/collect-pine-data-reference.py. A documented identifier can still
// lack a corresponding source on this installation.
//
//go:embed pine_catalog.json
var pineCatalogJSON []byte

var pineDataCatalog struct {
	Financial map[string][]string
	Economic  struct{ Regions, Fields []string }
}

func init() {
	if err := json.Unmarshal(pineCatalogJSON, &pineDataCatalog); err != nil {
		panic(err)
	}
}

func (k pineSeriesKey) validate() (int, string) {
	if k.Function == "forecast" {
		if !pineCompanyKey.MatchString(k.Symbol) || (k.Field != "earnings" && k.Field != "dividends") || k.Period != "" {
			return 422, "公司預告需指定交易所代碼及 earnings 或 dividends"
		}
		return 0, ""
	}
	if k.Function != "financial" && k.Period != "" {
		return 422, "此資料請求不接受會計期間"
	}
	switch k.Function {
	case "seed":
		if !pineSeedRepo.MatchString(k.Symbol) || !pineSeedSymbol.MatchString(k.Field) {
			return 404, "無效的 Pine Seeds 來源或商品"
		}
		return 0, ""
	case "quandl":
		if !pineQuandlCode.MatchString(k.Symbol) {
			return 404, "無效的 Quandl 資料集代碼"
		}
		if !pineColumnIndex.MatchString(k.Field) {
			return 422, "Quandl 欄序由 0 開始"
		}
		return 0, ""
	case "currency_rate":
		if !pineCurrencyKey.MatchString(k.Symbol) || !pineCurrencyKey.MatchString(k.Field) {
			return 404, "無效的 Pine 幣別代碼"
		}
		return 0, ""
	case "economic":
		if !slices.Contains(pineDataCatalog.Economic.Regions, k.Symbol) {
			return 404, "無效的 Pine 國家或地區代碼"
		}
		if !slices.Contains(pineDataCatalog.Economic.Fields, k.Field) {
			return 422, "無效的經濟資料欄位"
		}
		return 0, ""
	case "dividends":
		if k.Field != "gross" && k.Field != "net" {
			return 422, "無效的股利欄位"
		}
	case "splits":
		if k.Field != "numerator" && k.Field != "denominator" {
			return 422, "無效的換股比例欄位"
		}
	case "earnings":
		if k.Field != "actual" && k.Field != "estimate" && k.Field != "standardized" {
			return 422, "無效的盈餘欄位"
		}
	case "financial":
		if !slices.Contains(pineDataCatalog.Financial[k.Field], k.Period) {
			return 422, "無效的財報欄位或期間"
		}
	default:
		return 422, "本站尚未提供此 Pine 資料請求"
	}
	if !pineCompanyKey.MatchString(k.Symbol) {
		return 404, "本站找不到指定交易所與商品"
	}
	return 0, ""
}

type pineObservation struct {
	Time       *int64   `json:"time"`
	Available  *int64   `json:"available_at"`
	Value      *float64 `json:"value"`
	Missing    bool     `json:"missing,omitempty"`
	Open       *float64 `json:"open,omitempty"`
	High       *float64 `json:"high,omitempty"`
	Low        *float64 `json:"low,omitempty"`
	Close      *float64 `json:"close,omitempty"`
	Volume     *float64 `json:"volume,omitempty"`
	EventClose *int64   `json:"close_time,omitempty"`
}

type pineImportBatch struct {
	pineSeriesKey
	Unit     string            `json:"unit"`
	Source   string            `json:"source"`
	Revision int64             `json:"revision"`
	Items    []pineObservation `json:"items"`
}

func (s *Server) importPineData(w http.ResponseWriter, r *http.Request) {
	var batch pineImportBatch
	if !decode(w, r, &batch) {
		return
	}
	if batch.Function == "forecast" {
		fail(w, 400, "公司預告請使用 /admin/pine-forecasts 匯入完整公告")
		return
	}
	if status, reason := batch.validate(); status != 0 {
		fail(w, status, reason)
		return
	}
	batch.Source = strings.TrimSpace(batch.Source)
	batch.Unit = strings.TrimSpace(batch.Unit)
	if batch.Source == "" || len(batch.Source) > 512 || batch.Unit == "" || len(batch.Unit) > 96 || strings.ContainsRune(batch.Source+batch.Unit, 0) || batch.Revision < 1 || batch.Items == nil {
		fail(w, 400, "請提供來源、單位、正整數 revision 和 items 陣列")
		return
	}
	switch batch.Function {
	case "seed":
		if batch.Unit != "OHLCV" {
			fail(w, 400, "Pine Seeds 資料單位請用 OHLCV")
			return
		}
	case "currency_rate":
		if batch.Unit != batch.Field+"/"+batch.Symbol {
			fail(w, 400, "匯率單位應為報價幣別／基準幣別，例如 TWD/USD")
			return
		}
	case "splits":
		if batch.Unit != "ratio" {
			fail(w, 400, "換股分子與分母單位請用 ratio")
			return
		}
	case "dividends", "earnings":
		if !pinePerShareUnit.MatchString(batch.Unit) {
			fail(w, 400, "請指定每股金額單位，例如 TWD/share")
			return
		}
	}
	allowsMissing := batch.Function == "dividends" || batch.Function == "earnings"
	seen := make(map[int64]bool, len(batch.Items))
	for i := range batch.Items {
		p := &batch.Items[i]
		if p.Missing && (!allowsMissing || p.Value != nil) {
			fail(w, 400, "missing 只用於已確認缺值的股利與盈餘觀測")
			return
		}
		if p.EventClose != nil && ((batch.Function != "dividends" && batch.Function != "splits" && batch.Function != "earnings") ||
			p.Time == nil || !validPineMillis(*p.EventClose) || *p.EventClose <= *p.Time) {
			fail(w, 400, "公司事件的 close_time 必須是晚於 time 的來源收棒時間（Unix 毫秒）")
			return
		}
		if batch.Function == "seed" {
			if p.Time == nil || *p.Time%86400000 != 0 || p.Value != nil || p.Open == nil || p.High == nil || p.Low == nil || p.Close == nil || p.Volume == nil || *p.Volume < 0 || *p.Low > min(*p.Open, *p.Close) || *p.High < max(*p.Open, *p.Close) {
				fail(w, 400, "Pine Seeds 需每日 UTC 00:00 的完整有效 OHLCV，成交量可為零")
				return
			}
			p.Value = p.Close
		} else if p.Open != nil || p.High != nil || p.Low != nil || p.Close != nil || p.Volume != nil {
			fail(w, 400, "OHLCV 欄位僅用於 Pine Seeds")
			return
		}
		if p.Time == nil || p.Available == nil || !validPineMillis(*p.Time) || !validPineMillis(*p.Available) || seen[*p.Time] {
			fail(w, 400, "每筆觀測需有唯一的有效時間及可得時間（Unix 毫秒）")
			return
		}
		if !p.Missing && (p.Value == nil || math.IsNaN(*p.Value) || math.IsInf(*p.Value, 0)) {
			fail(w, 400, "每筆有值的觀測需提供有限數值")
			return
		}
		if (batch.Function == "splits" || batch.Function == "currency_rate") && *p.Value <= 0 {
			fail(w, 400, "換股比例與匯率應為正數")
			return
		}
		seen[*p.Time] = true
	}
	sort.Slice(batch.Items, func(i, j int) bool { return *batch.Items[i].Time < *batch.Items[j].Time })
	body, _ := json.Marshal(batch)
	digest := sha256.Sum256(body)
	ctx := r.Context()
	tx, err := s.S.DB.Begin(ctx)
	if err != nil {
		s.dbError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	k := batch.pineSeriesKey
	_, err = tx.Exec(ctx, `INSERT INTO pine_data_series(function_name,symbol,field,period,unit,source) VALUES($1,$2,$3,$4,$5,$6)
		ON CONFLICT(function_name,symbol,field,period) DO NOTHING`, k.Function, k.Symbol, k.Field, k.Period, batch.Unit, batch.Source)
	if err != nil {
		s.dbError(w, err)
		return
	}
	var id, revision int64
	var currentDigest []byte
	var unit, source string
	err = tx.QueryRow(ctx, `SELECT id,revision,unit,source,digest FROM pine_data_series WHERE function_name=$1 AND symbol=$2 AND field=$3 AND period=$4 FOR UPDATE`, k.Function, k.Symbol, k.Field, k.Period).Scan(&id, &revision, &unit, &source, &currentDigest)
	if err != nil {
		s.dbError(w, err)
		return
	}
	if revision == batch.Revision && bytes.Equal(currentDigest, digest[:]) {
		write(w, 200, map[string]any{"revision": revision, "items": len(batch.Items)})
		return
	}
	if revision+1 != batch.Revision || unit != batch.Unit || source != batch.Source {
		fail(w, 409, "來源與單位須一致，請用上一個 revision 加一")
		return
	}
	if len(batch.Items) > 0 {
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"pine_observations"}, []string{"series_id", "effective_ms", "available_ms", "revision", "value", "seed_open", "seed_high", "seed_low", "seed_volume", "event_close_ms"}, pgx.CopyFromSlice(len(batch.Items), func(i int) ([]any, error) {
			p := batch.Items[i]
			return []any{id, *p.Time, *p.Available, batch.Revision, p.Value, p.Open, p.High, p.Low, p.Volume, p.EventClose}, nil
		}))
		if err != nil {
			s.dbError(w, err)
			return
		}
	}
	_, err = tx.Exec(ctx, "UPDATE pine_data_series SET revision=$2,digest=$3 WHERE id=$1", id, batch.Revision, digest[:])
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"revision": batch.Revision, "items": len(batch.Items)})
}

func validPineMillis(ms int64) bool { return ms >= -62135596800000 && ms < 253402300800000 }

// A series that has been registered and contains no eligible observations is a
// valid empty result. An unknown key may instead use a curated local adapter.
func (s *Server) readImportedPineData(w http.ResponseWriter, r *http.Request, k pineSeriesKey, end string) bool {
	ctx := r.Context()
	var id, revision int64
	var unit, source string
	err := s.S.DB.QueryRow(ctx, `SELECT id,unit,source,revision FROM pine_data_series WHERE function_name=$1 AND symbol=$2 AND field=$3 AND period=$4`, k.Function, k.Symbol, k.Field, k.Period).Scan(&id, &unit, &source, &revision)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	if err != nil {
		s.dbError(w, err)
		return true
	}
	day, _ := time.ParseInLocation("2006-01-02", end, realtime.Taipei)
	cutoff := min(day.AddDate(0, 0, 1).UnixMilli()-1, time.Now().UnixMilli())
	if k.Function == "seed" {
		bars, err := s.S.JSON(ctx, `SELECT to_jsonb(candle) FROM (
			SELECT DISTINCT ON(effective_ms) effective_ms AS "openTime",effective_ms+86400000 AS "closeTime",
			seed_open AS open,seed_high AS high,seed_low AS low,value AS close,seed_volume AS volume,available_ms AS "availableAt"
			FROM pine_observations WHERE series_id=$1 AND effective_ms<=$2 AND available_ms<=$2 AND revision<=$3
			ORDER BY effective_ms,revision DESC
		) candle ORDER BY candle."openTime"`, id, cutoff, revision)
		if err != nil {
			s.dbError(w, err)
		} else {
			write(w, 200, map[string]any{"items": bars, "dataset": source, "unit": unit, "revision": revision})
		}
		return true
	}
	// Fiscal and economic history retain the provider's observation anchor.
	// Only revisions published by the analysis cutoff are eligible.
	economic := k.Function == "economic"
	anchored := economic || (k.Function == "financial" && k.Period != "D")
	rows, err := s.S.DB.Query(ctx, `SELECT effective_ms,available_ms,revision,value,event_close_ms FROM pine_observations
		WHERE series_id=$1 AND effective_ms<=$2 AND available_ms<=$2 AND revision<=$3
		ORDER BY CASE WHEN $4 THEN effective_ms ELSE GREATEST(effective_ms,available_ms) END,effective_ms,revision`, id, cutoff, revision, anchored)
	if err != nil {
		s.dbError(w, err)
		return true
	}
	defer rows.Close()
	items := []pineEventPoint{}
	var lastEffective, lastRevision int64
	for rows.Next() {
		var effective, available, rev int64
		var val *float64
		var close *int64
		if err = rows.Scan(&effective, &available, &rev, &val, &close); err != nil {
			s.dbError(w, err)
			return true
		}
		if len(items) > 0 && (effective < lastEffective || effective == lastEffective && rev < lastRevision) {
			continue
		}
		when := effective
		if !anchored {
			when = max(effective, available)
		}
		point := pineEventPoint{Time: when, Value: val}
		if economic {
			point.AvailableAt = &available
		}
		if close != nil {
			point.OpenTime, point.CloseTime, point.AvailableAt = &effective, close, &available
		}
		if len(items) > 0 && items[len(items)-1].Time == when {
			items[len(items)-1] = point
		} else {
			items = append(items, point)
		}
		lastEffective, lastRevision = effective, rev
	}
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return true
	}
	write(w, 200, map[string]any{"items": items, "dataset": source, "unit": unit, "revision": revision})
	return true
}
