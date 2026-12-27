package httpapi

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Every answer of the API says which files the page of today starts with.
func TestWebVersion(t *testing.T) {
	dir := t.TempDir()
	s := &Server{WebDir: dir}
	srv := httptest.NewServer(s.Handler())
	defer srv.Close()
	version := func(path string) string {
		t.Helper()
		r, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		return r.Header.Get(webVersionHeader)
	}
	if got := version("/api/v1/nothing"); got != "" {
		t.Fatal("no page, yet a version", got)
	}
	page := func(body string, at time.Time) {
		t.Helper()
		path := filepath.Join(dir, "index.html")
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
	const head = `<script src="/theme-init.js"></script><link rel="icon" href="/favicon.svg"/><link rel="modulepreload" crossorigin href="/assets/editor-1.js">`
	page(head+`<script type="module" crossorigin src="/assets/index-A.js"></script><link rel="stylesheet" crossorigin href="/assets/index-A.css">`, time.Unix(1000, 0))
	if got := version("/api/v1/nothing"); got != "index-A.js index-A.css" {
		t.Fatal(got)
	}
	// The same length, a new build: read again.
	page(head+`<script type="module" crossorigin src="/assets/index-B.js"></script><link rel="stylesheet" crossorigin href="/assets/index-A.css">`, time.Unix(2000, 0))
	if got := version("/api/v1/nothing"); got != "index-B.js index-A.css" {
		t.Fatal(got)
	}
	if got := version("/theme-init.js"); got != "" {
		t.Fatal("files carry it too", got)
	}
}
