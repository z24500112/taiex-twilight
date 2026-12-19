package httpapi

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The page and the files without a content hash are checked on every visit;
// the hashed assets are kept a year.
func TestStaticCacheHeaders(t *testing.T) {
	dir := t.TempDir()
	for name, body := range map[string]string{"index.html": "page", "notify-sw.js": "worker", "assets/index-C8TB6LEP.js": "code"} {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s := &Server{WebDir: dir}
	for path, want := range map[string]string{
		"/":                         "no-cache",
		"/?notify_delivery=12":      "no-cache",
		"/notify-sw.js":             "no-cache",
		"/assets/index-C8TB6LEP.js": "public, max-age=31536000, immutable",
	} {
		w := httptest.NewRecorder()
		s.static(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 200 || w.Header().Get("Cache-Control") != want {
			t.Errorf("%s: %d %q", path, w.Code, w.Header().Get("Cache-Control"))
		}
	}
	w := httptest.NewRecorder()
	s.static(w, httptest.NewRequest("GET", "/assets/index-OLD00000.js", nil))
	if w.Code != 404 || w.Header().Get("Cache-Control") == "public, max-age=31536000, immutable" {
		t.Fatalf("a missing asset: %d %q", w.Code, w.Header().Get("Cache-Control"))
	}
}
