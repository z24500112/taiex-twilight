package httpapi

import (
	"context"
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
