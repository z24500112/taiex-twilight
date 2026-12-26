package httpapi

import (
	"mime"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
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

// A large file goes out as the packed copy beside it, to who can read it.
func TestStaticSendsThePackedCopy(t *testing.T) {
	dir := t.TempDir()
	put := func(name, body string, age time.Duration) {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age).Truncate(time.Second)
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
	put("pine-engine.wasm", "engine", time.Hour)
	put("pine-engine.wasm.br", "br copy", time.Minute)
	put("pine-engine.wasm.gz", "gz copy", time.Minute)
	put("stale.js", "new code", time.Minute)
	put("stale.js.gz", "old copy", time.Hour)
	put("plain.js", "code", time.Hour)
	s := &Server{WebDir: dir}
	get := func(path string, headers ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		for i := 0; i < len(headers); i += 2 {
			r.Header.Set(headers[i], headers[i+1])
		}
		w := httptest.NewRecorder()
		s.static(w, r)
		return w
	}
	for _, c := range []struct{ path, accept, encoding, body, kind, vary string }{
		{"/pine-engine.wasm", "gzip, deflate, br, zstd", "br", "br copy", "application/wasm", "Accept-Encoding"},
		{"/pine-engine.wasm", "gzip, deflate", "gzip", "gz copy", "application/wasm", "Accept-Encoding"},
		{"/pine-engine.wasm", "br;q=0, gzip;q=0.5", "gzip", "gz copy", "application/wasm", "Accept-Encoding"},
		{"/pine-engine.wasm", "", "", "engine", "application/wasm", "Accept-Encoding"},
		{"/stale.js", "gzip, br", "", "new code", mime.TypeByExtension(".js"), ""},
		{"/plain.js", "gzip, br", "", "code", mime.TypeByExtension(".js"), ""},
	} {
		w := get(c.path, "Accept-Encoding", c.accept)
		h := w.Header()
		if w.Code != 200 || h.Get("Content-Encoding") != c.encoding || w.Body.String() != c.body || h.Get("Content-Type") != c.kind ||
			h.Get("Vary") != c.vary || h.Get("Content-Length") != strconv.Itoa(len(c.body)) || h.Get("Cache-Control") != "no-cache" {
			t.Errorf("%s %q: %d %q %v", c.path, c.accept, w.Code, w.Body.String(), h)
		}
	}
	// A part is one of the file itself, and an unchanged file is not sent again.
	if w := get("/pine-engine.wasm", "Accept-Encoding", "br", "Range", "bytes=0-2"); w.Code != 206 || w.Body.String() != "eng" || w.Header().Get("Content-Encoding") != "" {
		t.Errorf("a range: %d %q %v", w.Code, w.Body.String(), w.Header())
	}
	since := get("/pine-engine.wasm", "Accept-Encoding", "br").Header().Get("Last-Modified")
	if w := get("/pine-engine.wasm", "Accept-Encoding", "br", "If-Modified-Since", since); w.Code != 304 || w.Body.Len() != 0 || w.Header().Get("Content-Length") != "" {
		t.Errorf("unchanged: %d %d %v", w.Code, w.Body.Len(), w.Header())
	}
}
