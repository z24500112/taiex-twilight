package httpapi

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"twstock/internal/store"
)

// TestPineSiteSnapshot records the site's own API answers for the requests a
// native v6 probe replay makes (scripts/pine-v6-probe.cjs), through the same
// handlers the stock page calls. It runs only when PINE_SITE_SNAPSHOT_PATHS
// names a JSON array of /api/v1-relative paths, PINE_SITE_SNAPSHOT_DATABASE_URL
// the site's database and PINE_SITE_SNAPSHOT_OUT the output file. It only
// reads from the database.
func TestPineSiteSnapshot(t *testing.T) {
	input, database, output := os.Getenv("PINE_SITE_SNAPSHOT_PATHS"), os.Getenv("PINE_SITE_SNAPSHOT_DATABASE_URL"), os.Getenv("PINE_SITE_SNAPSHOT_OUT")
	if input == "" || database == "" || output == "" {
		t.Skip("set PINE_SITE_SNAPSHOT_PATHS, PINE_SITE_SNAPSHOT_DATABASE_URL and PINE_SITE_SNAPSHOT_OUT to record a site snapshot")
	}
	raw, err := os.ReadFile(input)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	if err := json.Unmarshal(raw, &paths); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(context.Background(), database)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{S: st}
	type response struct {
		Status int `json:"status"`
		Body   any `json:"body"`
	}
	responses := map[string]response{}
	for _, path := range paths {
		parsed, err := url.Parse(path)
		if err != nil {
			t.Fatal(err)
		}
		segments := strings.SplitN(strings.TrimPrefix(parsed.Path, "/"), "/", 2)
		// Minute candles: /realtime/candles/<code>.
		if len(segments) == 2 && segments[0] == "realtime" && strings.HasPrefix(segments[1], "candles/") {
			segments = []string{"realtime/candles", strings.TrimPrefix(segments[1], "candles/")}
			// The preceding day with minutes: /realtime/candles/<code>/date.
			if code, ok := strings.CutSuffix(segments[1], "/date"); ok {
				segments = []string{"realtime/candles/date", code}
			}
		}
		if len(segments) != 2 {
			t.Fatalf("unsupported path %s", path)
		}
		r := httptest.NewRequest("GET", "/api/v1"+path, nil)
		symbol, err := url.PathUnescape(segments[1])
		if err != nil {
			t.Fatal(err)
		}
		r.SetPathValue("symbol", symbol)
		w := httptest.NewRecorder()
		switch segments[0] {
		case "instruments":
			s.instrument(w, r)
		case "pine-data":
			s.pineEventSeries(w, r)
		case "prices":
			s.prices(w, r)
		case "pine-adjustments":
			s.pineAdjustments(w, r)
		case "realtime/candles":
			// A member's view: the recovery notes of an administrator stay out.
			s.realtimeCandles(w, r.WithContext(context.WithValue(r.Context(), identityKey, identity{Role: "member", Status: "active"})))
		case "realtime/candles/date":
			s.candleDate(w, r)
		default:
			t.Fatalf("unsupported path %s", path)
		}
		var body any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		responses[path] = response{w.Code, body}
	}
	through := os.Getenv("PINE_SITE_SNAPSHOT_THROUGH")
	out, err := json.Marshal(map[string]any{"captured": time.Now().UTC().Format(time.RFC3339), "origin": "database handlers",
		"base": "/api/v1", "through": through, "responses": responses})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(output, out, 0o644); err != nil {
		t.Fatal(err)
	}
}
