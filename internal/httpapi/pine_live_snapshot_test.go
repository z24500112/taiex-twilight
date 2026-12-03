package httpapi

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// TestLivePineSiteSnapshot records the site's API responses for the paths
// listed in PINE_SNAPSHOT_PATHS, one /api/v1 path per line, into the gzip JSON
// file PINE_SNAPSHOT_OUT. A Pine replay serves them to the site's own feed, so
// the replay reads exactly what the stock page reads. It skips unless
// PINE_LIVE_DATABASE_URL names the populated database, which it only reads.
func TestLivePineSiteSnapshot(t *testing.T) {
	list, out := os.Getenv("PINE_SNAPSHOT_PATHS"), os.Getenv("PINE_SNAPSHOT_OUT")
	if list == "" || out == "" {
		t.Skip("set PINE_SNAPSHOT_PATHS and PINE_SNAPSHOT_OUT to record site responses")
	}
	s := livePineServer(t)
	// The data routes of server.go, without the session check.
	mux := http.NewServeMux()
	for pattern, handler := range map[string]http.HandlerFunc{
		"GET /api/v1/instruments/{symbol}":            s.instrument,
		"GET /api/v1/prices/{symbol}":                 s.prices,
		"GET /api/v1/pine-calendar":                   s.pineCalendar,
		"GET /api/v1/pine-adjustments/{symbol}":       s.pineAdjustments,
		"GET /api/v1/pine-data/{symbol}":              s.pineEventSeries,
		"GET /api/v1/pine-index/{symbol}":             s.pineIndexBars,
		"GET /api/v1/pine-tape/{symbol}":              s.pineTape,
		"GET /api/v1/realtime/candles/{symbol}/date":  s.candleDate,
		"GET /api/v1/realtime/candles/{symbol}":       s.realtimeCandles,
		"GET /api/v1/realtime/quotes":                 s.realtimeQuotes,
		"GET /api/v1/pine-libraries/{author}/{name}/{version}": s.getPineScript,
	} {
		mux.HandleFunc(pattern, handler)
	}
	file, err := os.Open(list)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	type response struct {
		Status int             `json:"status"`
		Body   json.RawMessage `json:"body"`
	}
	responses := map[string]response{}
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		path := strings.TrimSpace(scanner.Text())
		if path == "" {
			continue
		}
		recorder := httptest.NewRecorder()
		mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/v1"+path, nil))
		body := json.RawMessage(recorder.Body.Bytes())
		if !json.Valid(body) {
			body, _ = json.Marshal(recorder.Body.String())
		}
		responses[path] = response{recorder.Code, body}
		t.Logf("%d\t%s", recorder.Code, path)
	}
	if err = scanner.Err(); err != nil {
		t.Fatal(err)
	}
	target, err := os.Create(out)
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	writer, _ := gzip.NewWriterLevel(target, gzip.BestCompression)
	if err = json.NewEncoder(writer).Encode(responses); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
}
