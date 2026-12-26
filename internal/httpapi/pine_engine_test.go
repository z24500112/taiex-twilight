package httpapi

import (
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"twstock/internal/pinenotify"
)

// The administrator chooses the engine of the script notifications, and the
// service follows from the next stock on.
func TestPineEngineSetting(t *testing.T) {
	f := recoverySetup(t)
	ctx := context.Background()
	rust := pinenotify.UsesRust(f.app.S)
	call := func(method string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, "/admin/pine-engine", body)
		if code != want {
			t.Fatal(method, body, code, out)
		}
		return out
	}
	if out := call("GET", nil, 200); out["engine"] != "javascript" || out["alive"] != false || out["installed"] != false || out["last"] != nil || rust(ctx) {
		t.Fatal("without a choice", out)
	}
	if err := (&pinenotify.Worker{S: f.app.S, Rust: "b01d"}).Beat(ctx); err != nil {
		t.Fatal(err)
	}
	call("PUT", map[string]any{"engine": "fast"}, 400)
	if out := call("PUT", map[string]any{"engine": "rust"}, 200); out["engine"] != "rust" || out["alive"] != true || out["installed"] != true || out["updated_at"] == nil || !rust(ctx) {
		t.Fatal(out)
	}
	if out := call("PUT", map[string]any{"engine": "javascript"}, 200); out["engine"] != "javascript" || rust(ctx) {
		t.Fatal(out)
	}
	if f.count(t, `SELECT count(*) FROM member_audit WHERE action='pine_engine'`) != 2 {
		t.Fatal("changes are not in the audit log")
	}
}

// The stock page's scripts run in the Rust engine unless an administrator
// chooses the original one: its files are then not there for any page.
func TestPineChartEngineSetting(t *testing.T) {
	f := recoverySetup(t)
	f.app.WebDir = t.TempDir()
	call := func(method string, body any, want int) map[string]any {
		t.Helper()
		code, out := otpHTTP(t, f.client, f.srv.URL, method, "/admin/pine-chart-engine", body)
		if code != want {
			t.Fatal(method, body, code, out)
		}
		return out
	}
	files := func() (codes [2]int) {
		t.Helper()
		for i, name := range []string{"/pine-engine.wasm", "/pine-rust-worker.js"} {
			w := httptest.NewRecorder()
			f.app.static(w, httptest.NewRequest("GET", name, nil))
			codes[i] = w.Code
			if w.Code == 404 && strings.Contains(w.Header().Get("Cache-Control"), "max-age") {
				t.Fatal(name, w.Header())
			}
		}
		return codes
	}
	if out := call("GET", nil, 200); out["engine"] != "rust" || out["installed"] != false || out["updated_at"] != nil || files() != [2]int{404, 404} {
		t.Fatal("a build without the engine", out)
	}
	for name := range chartEngineFiles {
		if err := os.WriteFile(filepath.Join(f.app.WebDir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if out := call("GET", nil, 200); out["installed"] != true || files() != [2]int{200, 200} {
		t.Fatal(out, files())
	}
	call("PUT", map[string]any{"engine": ""}, 400)
	if out := call("PUT", map[string]any{"engine": "javascript"}, 200); out["engine"] != "javascript" || out["updated_at"] == nil || files() != [2]int{404, 404} {
		t.Fatal(out, files())
	}
	if out := call("PUT", map[string]any{"engine": "rust"}, 200); out["engine"] != "rust" || files() != [2]int{200, 200} {
		t.Fatal(out, files())
	}
	if f.count(t, `SELECT count(*) FROM member_audit WHERE action='pine_chart_engine' AND reason LIKE '進階分析引擎改為%'`) != 2 {
		t.Fatal("changes are not in the audit log")
	}
	// The notifications' choice is its own.
	if f.count(t, `SELECT count(*) FROM settings WHERE key='pine-notify-engine'`) != 0 {
		t.Fatal("the notifications' engine changed")
	}
}
