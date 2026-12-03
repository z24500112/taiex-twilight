package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"twstock/internal/store"
)

// These checks read the site's stored statements. They never write and skip
// unless PINE_LIVE_DATABASE_URL names a database populated by the importer.
func livePineServer(t *testing.T) *Server {
	t.Helper()
	database := os.Getenv("PINE_LIVE_DATABASE_URL")
	if database == "" {
		t.Skip("set PINE_LIVE_DATABASE_URL to read the imported statements")
	}
	config, err := pgxpool.ParseConfig(database)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["timezone"] = "Asia/Taipei"
	config.ConnConfig.RuntimeParams["default_transaction_read_only"] = "on"
	pool, err := pgxpool.NewWithConfig(context.Background(), config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return &Server{S: &store.Store{DB: pool}}
}

func livePineSeries(t *testing.T, s *Server, symbol, query string) (int, []pineEventPoint, string) {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "/api/v1/pine-data/"+symbol+"?"+query, nil)
	request.SetPathValue("symbol", symbol)
	response := httptest.NewRecorder()
	s.pineEventSeries(response, request)
	var body struct {
		Items []pineEventPoint `json:"items"`
		Error string           `json:"error"`
	}
	_ = json.Unmarshal(response.Body.Bytes(), &body)
	if body.Error == "" && response.Code != 200 {
		body.Error = strings.TrimSpace(response.Body.String())
	}
	return response.Code, body.Items, body.Error
}

func livePineEnd() string {
	if end := os.Getenv("PINE_LIVE_END"); end != "" {
		return end
	}
	return time.Now().In(time.FixedZone("Asia/Taipei", 8*3600)).Format(time.DateOnly)
}

func livePineFields() []string {
	fields := make([]string, 0, len(pineQuarterlyMetrics)+len(pineDerivedFinancials))
	for field := range pineQuarterlyMetrics {
		fields = append(fields, field)
	}
	if os.Getenv("PINE_LIVE_DERIVED") != "" {
		fields = fields[:0]
		for field := range pineDerivedFinancials {
			fields = append(fields, field)
		}
	}
	sort.Strings(fields)
	return fields
}

// Every mapped field and period answers for issuers without curated filings.
func TestLivePineFinancialsForAllIssuers(t *testing.T) {
	s := livePineServer(t)
	end := livePineEnd()
	symbols := strings.Fields(os.Getenv("PINE_LIVE_SYMBOLS"))
	if len(symbols) == 0 {
		symbols = []string{"TWSE:2454", "TWSE:2412", "TWSE:1101", "TWSE:2882", "TWSE:2603", "TPEX:5483", "TPEX:8299"}
	}
	for _, symbol := range symbols {
		for _, field := range livePineFields() {
			for _, period := range []string{"FQ", "FH", "FY", "TTM"} {
				code, items, reason := livePineSeries(t, s, symbol, "function=financial&field="+field+"&period="+period+"&end="+end)
				if code >= 500 {
					t.Errorf("%s %s %s: %d %s", symbol, field, period, code, reason)
					continue
				}
				for i := 1; i < len(items); i++ {
					if items[i].Time <= items[i-1].Time {
						t.Errorf("%s %s %s: times not increasing at %d", symbol, field, period, i)
						break
					}
				}
				last := "-"
				if len(items) > 0 && items[len(items)-1].Value != nil {
					point := items[len(items)-1]
					last = fmt.Sprintf("%s %g", time.UnixMilli(point.Time).UTC().Format(time.DateOnly), *point.Value)
				}
				if code != 200 {
					last = reason
				}
				t.Logf("%s\t%s\t%s\t%d\t%d\t%s", symbol, field, period, code, len(items), last)
			}
		}
	}
}

// Splits and net dividends answer for every listed issue from the exchange's
// split, par-value and stock dividend records.
func TestLivePineShareActionsForAllIssuers(t *testing.T) {
	s := livePineServer(t)
	end := livePineEnd()
	symbols := strings.Fields(os.Getenv("PINE_LIVE_SHARE_SYMBOLS"))
	if len(symbols) == 0 {
		symbols = []string{"TWSE:0050", "TWSE:2330", "TWSE:2063", "TPEX:7944", "TWSE:2327", "TWSE:00662", "TWSE:2454", "TPEX:5904"}
	}
	for _, symbol := range symbols {
		for _, query := range []string{"function=splits&field=numerator", "function=splits&field=denominator",
			"function=dividends&field=gross", "function=dividends&field=net",
			"function=earnings&field=actual", "function=earnings&field=estimate"} {
			code, items, reason := livePineSeries(t, s, symbol, query+"&end="+end)
			if code >= 500 {
				t.Errorf("%s %s: %d %s", symbol, query, code, reason)
				continue
			}
			var values []string
			for _, point := range items {
				day := time.UnixMilli(point.Time).In(time.FixedZone("Asia/Taipei", 8*3600)).Format(time.DateOnly)
				if point.Value == nil {
					values = append(values, day+"=na")
				} else {
					values = append(values, fmt.Sprintf("%s=%.10g", day, *point.Value))
				}
			}
			if len(values) > 8 {
				values = values[len(values)-8:]
			}
			t.Logf("%s\t%s\t%d\t%d\t%s %s", symbol, query, code, len(items), strings.Join(values, " "), reason)
		}
	}
}

// The generic statements of the curated issuers, set beside their curated
// series, list the corrections the curated filings make.
func TestLivePineGenericMatchesCuratedIssuers(t *testing.T) {
	s := livePineServer(t)
	end := livePineEnd()
	same, differ, onlyCurated, onlyGeneric := 0, 0, 0, 0
	for _, symbol := range []string{"TWSE:2330", "TWSE:2317", "TPEX:6488"} {
		exchange, code, _ := strings.Cut(symbol, ":")
		for _, field := range livePineFields() {
			metric := pineQuarterlyMetrics[field]
			for _, period := range []string{"FQ", "FH", "FY", "TTM"} {
				status, curated, _ := livePineSeries(t, s, symbol, "function=financial&field="+field+"&period="+period+"&end="+end)
				if status != 200 {
					continue
				}
				args := []any{code, end, exchange, metric.dataset, metric.key, period, "[]"}
				query := pineGenericCashFlowPeriods + pineCashFlowFiscalClose
				if period == "FH" {
					query = pineGenericCashFlowPeriods + pineFinancialAnchor
				}
				if metric.dataset != "TaiwanStockCashFlowsStatement" {
					addend := ""
					if field == "TOTAL_OPER_EXPENSE" {
						addend = "OperatingExpenses"
					}
					args = append(args, addend)
					query = pineGenericFinancialRows + pineFiscalCloseFinancialAnchor
					if period == "FH" {
						query = pineGenericFinancialRows + pineFinancialAnchor
					}
				}
				rows, err := s.S.DB.Query(context.Background(), `SELECT x.event_time,x.value FROM (`+query+`) AS x(event_time,value,event_date) ORDER BY 1`, args...)
				if err != nil {
					t.Fatalf("%s %s %s: %v", symbol, field, period, err)
				}
				generic := map[int64]float64{}
				for rows.Next() {
					var stamp time.Time
					var value *float64
					if err = rows.Scan(&stamp, &value); err != nil {
						t.Fatal(err)
					}
					if value != nil {
						v := *value
						if field == "COST_OF_GOODS" || field == "TOTAL_OPER_EXPENSE" {
							v = -v
						}
						generic[stamp.UnixMilli()] = v
					}
				}
				rows.Close()
				seen := map[int64]bool{}
				for _, point := range curated {
					if point.Value == nil {
						continue
					}
					seen[point.Time] = true
					value, ok := generic[point.Time]
					switch {
					case !ok:
						onlyCurated++
						t.Logf("curated only\t%s\t%s\t%s\t%s\t%g", symbol, field, period, time.UnixMilli(point.Time).UTC().Format(time.DateOnly), *point.Value)
					case math.Abs(value-*point.Value) > 1e-6*math.Max(1, math.Abs(*point.Value)):
						differ++
						t.Logf("differs\t%s\t%s\t%s\t%s\tcurated %g\tgeneric %g", symbol, field, period, time.UnixMilli(point.Time).UTC().Format(time.DateOnly), *point.Value, value)
					default:
						same++
					}
				}
				for stamp, value := range generic {
					if !seen[stamp] && len(curated) > 0 {
						onlyGeneric++
						t.Logf("generic only\t%s\t%s\t%s\t%s\t%g", symbol, field, period, time.UnixMilli(stamp).UTC().Format(time.DateOnly), value)
					}
				}
			}
		}
	}
	t.Logf("same %d, differ %d, curated only %d, generic only %d", same, differ, onlyCurated, onlyGeneric)
}

// Every listed stock carries shares outstanding, a holder count and a sector category.
func TestLivePineInstrumentProfiles(t *testing.T) {
	s := livePineServer(t)
	end := livePineEnd()
	for _, code := range []string{"2330", "2317", "2454", "2882", "5483", "0050"} {
		request := httptest.NewRequest(http.MethodGet, "/api/v1/instruments/"+code+"?date="+end, nil)
		request.SetPathValue("symbol", code)
		response := httptest.NewRecorder()
		s.instrument(response, request)
		var body map[string]any
		_ = json.Unmarshal(response.Body.Bytes(), &body)
		t.Logf("%s\t%d\tshares=%v\tholders=%v\tcategory=%v", code, response.Code,
			body["pine_shares_outstanding_total"], body["pine_shareholders"], body["pine_industry_category"])
		if response.Code != 200 {
			t.Errorf("%s: %d %s", code, response.Code, response.Body.String())
		}
	}
}
